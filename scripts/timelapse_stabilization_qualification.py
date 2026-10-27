"""Timelapse Stabilization Qualification Harness (TS-00).

Synthetic-only qualification CLI runner and verification framework for 2D timelapse video
stabilization. Evaluates candidate alignment algorithms against synthetic ground-truth
transform fixtures in strict process-isolated scratch environments.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Dict, List, Optional, Sequence

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import numpy as np
import PIL

from scripts.ts00_io import (
    DIR_MODE,
    FILE_MODE,
    cleanup_dir,
    compute_bytes_sha256,
    compute_file_sha256,
    compute_tree_size,
    safe_write_json,
    validate_safe_output_dir,
    validate_safe_snapshot_file,
)
from scripts.ts00_video import (
    generate_case_videos,
    get_tool_version,
    load_rgb_image,
    save_rgb_image,
)
from scripts.ts00_worker import run_worker

DEFAULT_RSS_LIMIT_BYTES = 256 * 1024 * 1024  # 256 MiB
DEFAULT_OVERALL_TIMEOUT_SECONDS = 120.0
DEFAULT_PER_FRAME_SECONDS_BUDGET = 5.0
DEFAULT_SCRATCH_LIMIT_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB


def resolve_case_catalog(
    injected: Optional[Callable[[], List[Dict[str, Any]]]] = None,
) -> List[Dict[str, Any]]:
    """Resolves case catalog from injected mock or active writers (fails closed)."""
    if injected is not None:
        return injected()
    from vision.tests.stabilization_fixtures import case_catalog

    return case_catalog()


def resolve_generate_case(
    injected: Optional[Callable[[str], Dict[str, Any]]] = None,
) -> Callable[[str], Dict[str, Any]]:
    """Resolves case generator from injected mock or active writers (fails closed)."""
    if injected is not None:
        return injected
    from vision.tests.stabilization_fixtures import generate_case

    return generate_case


def resolve_verify_case(
    injected: Optional[Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]]] = None,
) -> Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]]:
    """Resolves verifier callable from injected mock or active writers (fails closed)."""
    if injected is not None:
        return injected
    from vision.tests.stabilization_verifier import verify_case

    return verify_case


def resolve_stabilize_frames(
    injected: Optional[Callable[..., Dict[str, Any]]] = None,
    *, reference_version: Optional[int] = None,
) -> Callable[..., Dict[str, Any]]:
    """Resolves stabilizer callable from injected mock or active writers (fails closed)."""
    if injected is not None:
        return injected
    if reference_version is not None:
        from functools import partial

        from vision.tests.references.admission import get_admission_profile
        from vision.tests.references.stabilization import stabilize_frames as reference_stabilize

        if reference_version not in (1, 2, 3, 4):
            raise ValueError("invalid_reference_version")
        profile = get_admission_profile({"version": reference_version})
        return partial(reference_stabilize, admission_profile=profile)
    from vision.timelapse_stabilization import stabilize_frames

    return stabilize_frames


def collect_module_sha256(rel_path: str) -> str:
    """Computes SHA-256 of a repository source file if it exists, else returns unavailable."""
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    abs_p = os.path.join(repo_root, rel_path)
    if os.path.exists(abs_p) and os.path.isfile(abs_p):
        loaded = sys.modules.get(rel_path[:-3].replace("/", "."))
        if loaded is not None and os.path.realpath(loaded.__file__) != os.path.realpath(abs_p):
            raise RuntimeError("qualification_module_origin_mismatch")
        return compute_file_sha256(abs_p)
    return "unavailable"


def collect_provenance(profile_name: Optional[str] = None, *, reference_version: Optional[int] = None) -> Dict[str, Any]:
    """Binds all source code hashes, environment versions, and frozen profile metadata."""
    import cv2

    from vision.stabilization_geometry import get_profile

    override = json.loads(profile_name) if profile_name is not None else None
    prof_data = get_profile(override)
    prof_json = json.dumps(prof_data, sort_keys=True)
    prof_hash = compute_bytes_sha256(prof_json.encode("utf-8"))

    from vision.stabilization_admission import get_admission_profile

    boundary_hashes = {}
    if reference_version is not None:
        from vision.tests.references.admission import get_admission_profile as reference_profile

        if reference_version not in (1, 2, 3, 4):
            raise ValueError("invalid_reference_version")
        admission = reference_profile({"version": reference_version})
        boundary_hashes = {
            "reference_" + name: collect_module_sha256("vision/tests/references/" + name + ".py")
            for name in ("__init__", "stabilization", "admission", "admission_v3", "motion")
        }
        boundary_hashes["reference_anchor_tracking"] = collect_module_sha256(
            "vision/stabilization_anchor_tracking.py")
    else:
        admission = get_admission_profile(None)

    return {
        "evaluation_boundary": "current_v5" if reference_version is None else "test_only_historical_reference",
        "admission_profile": admission,
        "code_hashes": {
            "runner": compute_file_sha256(os.path.abspath(__file__)),
            "io_module": collect_module_sha256("scripts/ts00_io.py"),
            "video_module": collect_module_sha256("scripts/ts00_video.py"),
            "worker_module": collect_module_sha256("scripts/ts00_worker.py"),
            "stabilizer": collect_module_sha256("vision/timelapse_stabilization.py"),
            "vision_package": collect_module_sha256("vision/__init__.py"),
            "fixture_package": collect_module_sha256("vision/tests/__init__.py"),
            "planner": collect_module_sha256("vision/stabilization_planner.py"),
            "admission": collect_module_sha256("vision/stabilization_admission.py"),
            "motion_admission": collect_module_sha256("vision/stabilization_motion_admission.py"),
            "validation_tracks": collect_module_sha256("vision/stabilization_validation_tracks.py"),
            "resampling": collect_module_sha256("vision/stabilization_resampling.py"),
            "analysis_profile": collect_module_sha256("vision/analysis_profile.py"),
            **boundary_hashes,
            "registration": collect_module_sha256("vision/stabilization_registration.py"),
            "crossfit": collect_module_sha256("vision/stabilization_crossfit.py"),
            "geometry": collect_module_sha256("vision/stabilization_geometry.py"),
            "fixtures": collect_module_sha256("vision/tests/stabilization_fixtures.py"),
            "fixture_catalog": collect_module_sha256("vision/tests/stabilization_fixtures_catalog.py"),
            "iteration_fixtures": collect_module_sha256("vision/tests/stabilization_iteration_fixtures.py"),
            "iteration_catalog": collect_module_sha256("vision/tests/stabilization_iteration_catalog.py"),
            "iteration_motifs": collect_module_sha256("vision/tests/stabilization_iteration_motifs.py"),
            "verifier": collect_module_sha256("vision/tests/stabilization_verifier.py"),
        },
        "profile": {
            "configuration": prof_data,
            "sha256": prof_hash,
        },
        "environment_versions": {
            "python": sys.version.split()[0],
            "numpy": np.__version__,
            "opencv": cv2.__version__,
            "pillow": PIL.__version__,
            "ffmpeg": get_tool_version(["ffmpeg", "-version"]),
            "ffprobe": get_tool_version(["ffprobe", "-version"]),
        },
    }


class QualificationRunner:
    def __init__(
        self,
        output_dir: str,
        case_catalog_fn: Optional[Callable[[], List[Dict[str, Any]]]] = None,
        generate_case_fn: Optional[Callable[[str], Dict[str, Any]]] = None,
        verify_case_fn: Optional[
            Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]]
        ] = None,
        stabilize_frames_fn: Optional[Callable[..., Dict[str, Any]]] = None,
        rss_limit_bytes: int = DEFAULT_RSS_LIMIT_BYTES,
        timeout_seconds: float = DEFAULT_OVERALL_TIMEOUT_SECONDS,
        per_frame_budget_seconds: float = DEFAULT_PER_FRAME_SECONDS_BUDGET,
        scratch_limit_bytes: int = DEFAULT_SCRATCH_LIMIT_BYTES,
        video_enabled: bool = True,
        ffmpeg_cmd: str = "ffmpeg",
        ffprobe_cmd: str = "ffprobe",
        profile: Optional[str] = None,
    ):
        from vision.stabilization_geometry import get_profile

        get_profile(json.loads(profile) if profile is not None else None)
        if (not isinstance(rss_limit_bytes, int) or rss_limit_bytes <= 0
                or not isinstance(scratch_limit_bytes, int) or scratch_limit_bytes <= 0
                or not np.isfinite(timeout_seconds) or timeout_seconds <= 0
                or not np.isfinite(per_frame_budget_seconds) or per_frame_budget_seconds <= 0):
            raise ValueError("Qualification resource limits must be finite and positive")
        self.output_dir = validate_safe_output_dir(output_dir)
        self.case_catalog_fn = case_catalog_fn
        self.generate_case_fn = generate_case_fn
        self.verify_case_fn = verify_case_fn
        self.stabilize_frames_fn = stabilize_frames_fn
        self.rss_limit_bytes = rss_limit_bytes
        self.timeout_seconds = timeout_seconds
        self.per_frame_budget_seconds = per_frame_budget_seconds
        self.scratch_limit_bytes = scratch_limit_bytes
        self.video_enabled = video_enabled
        self.ffmpeg_cmd = ffmpeg_cmd
        self.ffprobe_cmd = ffprobe_cmd
        self.profile = profile
        self.run_provenance: Optional[Dict[str, Any]] = None

    def spawn_worker(
        self,
        manifest_path: str,
        staging_dir: str,
        output_json: str,
    ) -> None:
        """Spawns child worker subprocess with bounded execution time and process termination."""
        cmd = [
            sys.executable,
            "-B",
            os.path.abspath(__file__),
            "--worker",
            "--manifest",
            manifest_path,
            "--staging-dir",
            staging_dir,
            "--output-json",
            output_json,
        ]
        if self.profile is not None:
            cmd.extend(["--profile", self.profile])

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            _, stderr = proc.communicate(timeout=self.timeout_seconds)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            proc.kill()
            proc.communicate()
            raise
        if proc.returncode != 0:
            raise RuntimeError(f"candidate_worker_exit_{proc.returncode}")

    def execute_case(self, case_id: str) -> Dict[str, Any]:
        """Executes full case qualification transaction under strict process and storage boundaries."""
        provenance_before = self.run_provenance or collect_provenance(self.profile)
        if collect_provenance(self.profile) != provenance_before:
            raise RuntimeError("qualification_code_or_profile_changed")
        if not case_id or os.path.basename(case_id) != case_id or ".." in case_id:
            raise ValueError(f"Invalid case ID: {case_id}")

        dest_case_dir = os.path.join(self.output_dir, case_id)
        if os.path.exists(dest_case_dir):
            raise FileExistsError(f"Destination case directory {dest_case_dir} already exists")

        # Exclusive scratch directory creation
        scratch_dir = tempfile.mkdtemp(prefix=f"ts00-{case_id}-", dir=self.output_dir)
        os.chmod(scratch_dir, DIR_MODE)

        try:
            gen_fn = resolve_generate_case(self.generate_case_fn)
            case = gen_fn(case_id)

            snapshots_dir = os.path.join(scratch_dir, "snapshots")
            os.makedirs(snapshots_dir, mode=DIR_MODE, exist_ok=False)

            manifest_entries: List[Dict[str, Any]] = []
            frames = case["frames"]
            timestamps = case.get("timestamps", [float(i) for i in range(len(frames))])
            source_ids = case.get("source_ids", [f"frame_{i}" for i in range(len(frames))])

            for idx, frame in enumerate(frames):
                fname = f"snapshot_{idx:04d}.png"
                fpath = os.path.join(snapshots_dir, fname)
                save_rgb_image(fpath, frame)
                fhash = compute_file_sha256(fpath)
                manifest_entries.append({
                    "index": idx,
                    "filename": fname,
                    "path": fpath,
                    "sha256": fhash,
                    "timestamp": timestamps[idx],
                    "source_id": source_ids[idx],
                })

            manifest_path = os.path.join(snapshots_dir, "snapshot_manifest.json")
            safe_write_json(manifest_path, manifest_entries, mode=FILE_MODE)
            manifest_hash = compute_file_sha256(manifest_path)

            candidate_staging_dir = os.path.join(scratch_dir, "candidate_staging")
            candidate_output_json = os.path.join(scratch_dir, "candidate_output.json")

            worker_err: Optional[str] = None
            worker_timed_out = False
            worker_started = time.monotonic()
            try:
                self.spawn_worker(manifest_path, candidate_staging_dir, candidate_output_json)
            except Exception as exc:
                worker_err = type(exc).__name__
                worker_timed_out = isinstance(exc, subprocess.TimeoutExpired)
            worker_wall_seconds = time.monotonic() - worker_started

            # Re-check snapshot integrity before encoding/verification
            snapshot_frames: List[np.ndarray] = []
            for entry in manifest_entries:
                validate_safe_snapshot_file(entry["path"], snapshots_dir)
                curr_hash = compute_file_sha256(entry["path"])
                if curr_hash != entry["sha256"]:
                    raise ValueError(f"Tamper detected: snapshot {entry['path']} hash changed")
                snapshot_frames.append(load_rgb_image(entry["path"]))

            # Scratch disk check during staging
            scratch_bytes = compute_tree_size(scratch_dir)
            scratch_passed = scratch_bytes <= self.scratch_limit_bytes

            if worker_err is not None:
                candidate_data = {
                    "status": "error",
                    "reason": worker_err,
                    "matrices": [np.eye(3).tolist() for _ in snapshot_frames],
                    "viewport": [0, 0, snapshot_frames[0].shape[1], snapshot_frames[0].shape[0]],
                    "retained_area": 1.0,
                    "peak_rss_kib": 0,
                    "elapsed_seconds": 0.0,
                    "frame_count": len(snapshot_frames),
                    "seconds_per_frame_avg": 0.0,
                    "seconds_per_frame_max": 0.0,
                    "staged_frame_paths": [],
                }
            else:
                with open(candidate_output_json, "r", encoding="utf-8") as f:
                    candidate_data = json.load(f)

            peak_rss_kib = candidate_data.get("peak_rss_kib") if worker_err is None else None
            peak_rss_bytes = peak_rss_kib * 1024 if peak_rss_kib is not None else None
            rss_passed = peak_rss_bytes <= self.rss_limit_bytes if peak_rss_bytes is not None else None

            elapsed_sec = worker_wall_seconds
            frame_count = candidate_data.get("frame_count", max(1, len(frames)))
            sec_per_frame_avg = elapsed_sec / max(1, frame_count)
            decode_hash_max = candidate_data.get("decode_hash_seconds_per_frame_max")
            timing_passed = sec_per_frame_avg <= self.per_frame_budget_seconds

            expected = case.get("expected", "align")
            status = candidate_data.get("status", "bypassed")
            failures: List[str] = []

            # Populate rendered frames from staged files or fallback
            after_frames: List[np.ndarray] = []
            staged_paths = candidate_data.get("staged_frame_paths", [])

            if status in ("aligned", "bypassed"):
                if len(staged_paths) != len(snapshot_frames):
                    raise RuntimeError("Candidate staged frame count does not match the snapshot")
                for p in staged_paths:
                    validate_safe_snapshot_file(p, candidate_staging_dir)
                    after_frames.append(load_rgb_image(p))
            else:
                after_frames = list(snapshot_frames)

            candidate_data["frames"] = after_frames
            if worker_err is not None:
                candidate_data["timestamps"] = [entry["timestamp"] for entry in manifest_entries]
                candidate_data["source_ids"] = [entry["source_id"] for entry in manifest_entries]

            # Status matching evaluation
            if expected == "align":
                if status != "aligned":
                    failures.append(f"Expected status 'aligned' but candidate reported '{status}'")
            elif expected == "bypass":
                if status != "bypassed":
                    failures.append(f"Expected status 'bypassed' but candidate reported '{status}'")
            elif expected == "identity":
                if status == "aligned":
                    for m in candidate_data.get("matrices", []):
                        if not np.allclose(m, np.eye(3), atol=1e-4):
                            failures.append("Candidate matrices are not identity as expected")
                            break
                elif status != "bypassed":
                    failures.append(f"Expected identity baseline aligned or bypassed, got '{status}'")
            elif expected == "align_or_bypass":
                if status not in ("aligned", "bypassed"):
                    failures.append(f"Expected 'aligned' or 'bypassed' but got '{status}'")

            verify_fn = resolve_verify_case(self.verify_case_fn)
            verif_res = verify_fn(case, candidate_data)
            num_passed = bool(verif_res.get("passed", False))
            num_failures = list(verif_res.get("failures", []))
            metrics = verif_res.get("metrics", {})

            all_failures = list(failures) + num_failures
            if rss_passed is not True:
                all_failures.append(
                    "Candidate RSS unmeasured" if peak_rss_bytes is None else
                    f"Candidate RSS {peak_rss_bytes} exceeds limit {self.rss_limit_bytes}"
                )
            if not scratch_passed:
                all_failures.append(
                    f"Scratch size {scratch_bytes} exceeds limit {self.scratch_limit_bytes}"
                )
            if not timing_passed:
                all_failures.append(
                    f"Seconds per frame avg {sec_per_frame_avg:.3f} exceeds budget {self.per_frame_budget_seconds}"
                )

            case_passed = (
                num_passed
                and rss_passed is True
                and scratch_passed
                and timing_passed
                and (len(failures) == 0)
                and (worker_err is None)
            )

            # Video generation
            video_artifacts: Optional[Dict[str, Any]] = None
            if self.video_enabled and (worker_err is None) and status in ("aligned", "bypassed"):
                video_artifacts = generate_case_videos(
                    before_frames=snapshot_frames,
                    after_frames=after_frames,
                    viewport=candidate_data.get(
                        "viewport",
                        [0, 0, snapshot_frames[0].shape[1], snapshot_frames[0].shape[0]],
                    ),
                    work_dir=scratch_dir,
                    ffmpeg_cmd=self.ffmpeg_cmd,
                    ffprobe_cmd=self.ffprobe_cmd,
                )
                for comparison in ("comparison_hardcut", "comparison_crossfade"):
                    if not all(video_artifacts[comparison].values()):
                        all_failures.append("Matched video timing parity failed")
                        case_passed = False
                # Re-verify disk budget after video encoding
                post_vid_bytes = compute_tree_size(scratch_dir)
                if post_vid_bytes > self.scratch_limit_bytes:
                    scratch_passed = False
                    all_failures.append(
                        f"Post-video scratch size {post_vid_bytes} exceeds limit {self.scratch_limit_bytes}"
                    )
                    case_passed = False

            # Portable snapshot manifest metadata (without private absolute paths)
            portable_snapshots = [
                {
                    "index": e["index"],
                    "filename": e["filename"],
                    "sha256": e["sha256"],
                    "timestamp": e["timestamp"],
                    "source_id": e["source_id"],
                }
                for e in manifest_entries
            ]

            report = {
                "case_id": case_id,
                "split": case.get("split", "unknown"),
                "family": case.get("family", "unknown"),
                "expected": expected,
                "candidate": {
                    "status": status,
                    "reason": candidate_data.get("reason"),
                    "matrices": candidate_data.get("matrices", []),
                    "viewport": candidate_data.get("viewport", [0, 0, 0, 0]),
                    "retained_area": candidate_data.get("retained_area", 0.0),
                },
                "qualification_verdict": {
                    "passed": case_passed,
                    "failures": all_failures,
                },
                "numerical_verification": {
                    "passed": num_passed,
                    "failures": num_failures,
                    "metrics": metrics,
                    "metrics_applicable": verif_res.get("metrics_applicable", False),
                    "metrics_reason": verif_res.get("metrics_reason"),
                },
                "performance": {
                    "peak_rss_bytes": peak_rss_bytes,
                    "peak_rss_kib": peak_rss_kib,
                    "peak_rss_source": candidate_data.get("peak_rss_source", "unmeasured"),
                    "elapsed_seconds": elapsed_sec,
                    "frame_count": frame_count,
                    "seconds_per_frame_avg": sec_per_frame_avg,
                    "decode_hash_seconds_per_frame_max": decode_hash_max,
                    "scratch_bytes": compute_tree_size(scratch_dir),
                    "limits": {
                        "rss_limit_bytes": self.rss_limit_bytes,
                        "rss_passed": rss_passed,
                        "scratch_limit_bytes": self.scratch_limit_bytes,
                        "scratch_passed": scratch_passed,
                        "timeout_limit_seconds": self.timeout_seconds,
                        "timeout_passed": not worker_timed_out,
                        "per_frame_budget_seconds": self.per_frame_budget_seconds,
                        "timing_passed": timing_passed,
                    },
                },
                "video_artifacts": video_artifacts,
                "provenance": provenance_before,
                "snapshots": portable_snapshots,
                "source_array_sha256": [compute_bytes_sha256(memoryview(frame)) for frame in snapshot_frames],
                "rendered_array_sha256": [compute_bytes_sha256(memoryview(frame)) for frame in after_frames],
                "snapshot_manifest_sha256": manifest_hash,
            }

            # Pre-publish integrity re-verification
            for entry in manifest_entries:
                curr_h = compute_file_sha256(entry["path"])
                if curr_h != entry["sha256"]:
                    raise ValueError(f"Pre-publish tamper detected on {entry['path']}")

            # Atomic publication
            if collect_provenance(self.profile) != provenance_before:
                raise RuntimeError("qualification_code_or_profile_changed")
            publish_stage = os.path.join(scratch_dir, "publish_stage")
            os.makedirs(publish_stage, mode=DIR_MODE, exist_ok=False)

            report_file = os.path.join(publish_stage, "case_report.json")
            safe_write_json(report_file, report, mode=FILE_MODE)

            if video_artifacts:
                stage_videos = os.path.join(publish_stage, "videos")
                src_videos = os.path.join(scratch_dir, "videos")
                if os.path.exists(src_videos):
                    os.replace(src_videos, stage_videos)

            os.replace(publish_stage, dest_case_dir)
            return report

        finally:
            cleanup_dir(scratch_dir)

    def run_all(self, case_ids: Optional[Sequence[str]] = None) -> Dict[str, Any]:
        """Executes qualification sequentially across all target cases."""
        self.run_provenance = collect_provenance(self.profile)
        catalog = resolve_case_catalog(self.case_catalog_fn)
        catalog_map = {c["id"]: c for c in catalog}

        if case_ids is not None and len(case_ids) > 0:
            target_ids = list(case_ids)
            for cid in target_ids:
                if cid not in catalog_map:
                    raise KeyError(f"Case '{cid}' not found in catalog")
        else:
            target_ids = [c["id"] for c in catalog]

        results = {}
        passed_count = 0
        failed_count = 0

        for cid in target_ids:
            report = self.execute_case(cid)
            passed = report["qualification_verdict"]["passed"]
            results[cid] = {
                "passed": passed,
                "failures": report["qualification_verdict"]["failures"],
            }
            if passed:
                passed_count += 1
            else:
                failed_count += 1

        summary = {
            "total_cases": len(target_ids),
            "passed_cases": passed_count,
            "failed_cases": failed_count,
            "cases": results,
        }
        summary_path = os.path.join(self.output_dir, "summary_report.json")
        tmp_summary = os.path.join(self.output_dir, f".summary_{os.getpid()}_{len(results)}.tmp")
        safe_write_json(tmp_summary, summary, mode=FILE_MODE)
        os.replace(tmp_summary, summary_path)
        return summary


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Timelapse Stabilization Qualification CLI Runner (TS-00)"
    )
    parser.add_argument(
        "--case",
        action="append",
        dest="cases",
        help="Target case ID (repeatable). If omitted, runs all catalog cases.",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List available cases in the synthetic catalog and exit.",
    )
    parser.add_argument(
        "--output",
        type=str,
        help="Output directory path for qualification results and reports.",
    )
    parser.add_argument(
        "--no-video",
        action="store_true",
        help="Skip video artifact encoding (focused numerical qualification).",
    )
    parser.add_argument(
        "--profile",
        type=str,
        default=None,
        help="Candidate analysis/stabilization profile.",
    )
    parser.add_argument(
        "--rss-limit-bytes",
        type=int,
        default=DEFAULT_RSS_LIMIT_BYTES,
        help="Candidate RSS memory ceiling in bytes (default: 256 MiB).",
    )
    parser.add_argument(
        "--scratch-limit-bytes",
        type=int,
        default=DEFAULT_SCRATCH_LIMIT_BYTES,
        help="Scratch disk ceiling in bytes (default: 2 GiB).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_OVERALL_TIMEOUT_SECONDS,
        help="Overall timeout in seconds per case (default: 120s).",
    )
    parser.add_argument(
        "--per-frame-budget",
        type=float,
        default=DEFAULT_PER_FRAME_SECONDS_BUDGET,
        help="Per-frame observation seconds budget (default: 5.0s).",
    )
    parser.add_argument(
        "--worker",
        action="store_true",
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--manifest",
        type=str,
        default=None,
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--staging-dir",
        type=str,
        default=None,
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--output-json",
        type=str,
        default=None,
        help=argparse.SUPPRESS,
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)

    if args.worker:
        if not args.manifest or not args.staging_dir or not args.output_json:
            sys.stderr.write("Worker mode requires --manifest, --staging-dir, and --output-json\n")
            return 2
        run_worker(
            manifest_path=args.manifest,
            staging_dir=args.staging_dir,
            output_json_path=args.output_json,
            profile=args.profile,
        )
        return 0

    if args.list:
        catalog = resolve_case_catalog()
        print(f"{'Case ID':<20} {'Split':<12} {'Family':<20} {'Expected':<12}")
        print("-" * 68)
        for c in catalog:
            print(
                f"{c['id']:<20} {c.get('split', ''):<12} {c.get('family', ''):<20} {c.get('expected', ''):<12}"
            )
        return 0

    if not args.output:
        sys.stderr.write("Error: --output directory is required when running qualification cases\n")
        return 2

    runner = QualificationRunner(
        output_dir=args.output,
        rss_limit_bytes=args.rss_limit_bytes,
        timeout_seconds=args.timeout,
        per_frame_budget_seconds=args.per_frame_budget,
        scratch_limit_bytes=args.scratch_limit_bytes,
        video_enabled=not args.no_video,
        profile=args.profile,
    )

    try:
        summary = runner.run_all(case_ids=args.cases)
    except Exception as exc:
        sys.stderr.write(f"Qualification error: {exc}\n")
        return 1

    return 0 if summary["failed_cases"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
