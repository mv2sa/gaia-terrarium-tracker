"""Thin frozen-V2 catalog evaluator for TS-00 algorithm iteration.

This module does not implement or tune any algorithm. It resolves the writer-owned iteration
fixture module lazily, freezes the fixture catalog into a portable hashed manifest, freezes the
candidate provenance built by the parent, and then delegates the actual per-case evaluation to the
existing :class:`~scripts.timelapse_stabilization_qualification.QualificationRunner` (which owns
the worker subprocess, resource caps, and numerical thresholds). Nothing here overrides those
thresholds or invents candidate/metrics data.
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import stat
import sys
from typing import Any, Callable, Optional, Sequence

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from scripts.ts00_io import (
    FILE_MODE,
    compute_bytes_sha256,
    compute_file_sha256,
    safe_write_json,
    validate_safe_output_dir,
)

FIXTURE_MODULE = "vision.tests.stabilization_iteration_fixtures"
CANDIDATE_CONTEXT = "ts00-candidate-v2"
CANDIDATE_FREEZE_VERSION = 1
RECEIPT_CONTEXT = "ts00-iteration-receipt"
RECEIPT_VERSION = 1
RECEIPT_NAME = "iteration_receipt.json"
MAX_FREEZE_BYTES = 2 * 1024 * 1024
_CODE_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")


class IterationUsageError(ValueError):
    """Invalid iteration selection/counts: a CLI/usage error (exit 2), never a no-go receipt."""


def _safe_reason(exc: BaseException) -> str:
    """Path-free persisted failure reason: a bare code, else the exception class name."""
    text = str(exc)
    return text if _CODE_RE.match(text) else type(exc).__name__


def _load_fixture_module() -> Any:
    import importlib

    return importlib.import_module(FIXTURE_MODULE)


def _qualification_module() -> Any:
    from scripts import timelapse_stabilization_qualification as qualification

    return qualification


def _collect_provenance() -> dict[str, Any]:
    return _qualification_module().collect_provenance()


# ── Fixture catalog + freeze (writer-owned module, resolved lazily) ──────────────────────────


def iteration_case_catalog(fixture_module: Any = None) -> list[dict[str, Any]]:
    """Return the frozen iteration catalog from the writer-owned fixture module."""
    module = fixture_module if fixture_module is not None else _load_fixture_module()
    return [dict(entry) for entry in module.iteration_case_catalog()]


def generate_iteration_case(case_id: str, fixture_module: Any = None) -> dict[str, Any]:
    """Generate one frozen iteration case from the writer-owned fixture module."""
    module = fixture_module if fixture_module is not None else _load_fixture_module()
    return module.generate_iteration_case(case_id)


def build_iteration_freeze_manifest(fixture_module: Any = None) -> dict[str, Any]:
    """Build the portable fixture freeze manifest (hashes/metadata, no private paths)."""
    module = fixture_module if fixture_module is not None else _load_fixture_module()
    return module.build_iteration_freeze_manifest()


def verify_iteration_freeze_manifest(manifest: dict[str, Any], fixture_module: Any = None) -> bool:
    """Re-freeze the fixture module and fail closed on any catalog/frame/module drift."""
    module = fixture_module if fixture_module is not None else _load_fixture_module()
    module.verify_iteration_freeze_manifest(manifest)
    return True


# ── Candidate provenance freeze (collector owned by the parent runner) ───────────────────────


def build_iteration_candidate_freeze(provenance_fn: Optional[Callable[[], dict[str, Any]]] = None) -> dict[str, Any]:
    """Capture the parent-owned candidate provenance and this evaluator's own entrypoint hash."""
    collector = provenance_fn if provenance_fn is not None else _collect_provenance
    return {
        "context": CANDIDATE_CONTEXT,
        "version": CANDIDATE_FREEZE_VERSION,
        "core_provenance": collector(),
        "entrypoint_sha256": compute_file_sha256(os.path.abspath(__file__)),
    }


def verify_iteration_candidate_freeze(
    candidate: Any,
    provenance_fn: Optional[Callable[[], dict[str, Any]]] = None,
) -> bool:
    """Require a well-formed candidate freeze whose provenance and entrypoint are unchanged."""
    if (
        not isinstance(candidate, dict)
        or candidate.get("context") != CANDIDATE_CONTEXT
        or candidate.get("version") != CANDIDATE_FREEZE_VERSION
    ):
        raise ValueError("invalid_candidate_freeze")
    collector = provenance_fn if provenance_fn is not None else _collect_provenance
    if candidate.get("core_provenance") != collector():
        raise RuntimeError("candidate_provenance_changed")
    if candidate.get("entrypoint_sha256") != compute_file_sha256(os.path.abspath(__file__)):
        raise RuntimeError("candidate_entrypoint_changed")
    return True


# ── Owned, private freeze-file I/O ───────────────────────────────────────────────────────────


def read_freeze_file(path: str) -> tuple[Any, str]:
    """Read a validated, caller-owned, private, single-linked JSON freeze file (<= 2 MiB).

    The file is opened once with ``O_RDONLY|O_NOFOLLOW|O_CLOEXEC`` and validated on the *opened
    descriptor*; the hashed bytes are exactly the bytes that were parsed, so a later path swap
    (or deletion) can never misattribute the consumed input.
    """
    if not path or not os.path.isabs(path):
        raise ValueError("freeze_path_must_be_absolute")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError("freeze_symlink_forbidden") from exc
        raise ValueError("freeze_open_failed") from exc
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("freeze_must_be_private_regular")
        if info.st_nlink != 1:
            raise ValueError("freeze_hardlink_forbidden")
        if info.st_size > MAX_FREEZE_BYTES:
            raise ValueError("freeze_too_large")
        raw = bytearray()
        while True:
            chunk = os.read(descriptor, min(65536, MAX_FREEZE_BYTES + 1 - len(raw)))
            if not chunk:
                break
            raw += chunk
            if len(raw) > MAX_FREEZE_BYTES:
                raise ValueError("freeze_too_large")
    finally:
        os.close(descriptor)
    payload = bytes(raw)
    try:
        data = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeError) as exc:
        raise ValueError("freeze_invalid_json") from exc
    return data, compute_bytes_sha256(payload)


def write_iteration_freeze(path: str, payload: Any) -> str:
    """Exclusively create a 0600 freeze file; an existing path is an error, never overwritten."""
    safe_write_json(path, payload, mode=FILE_MODE)
    return os.path.abspath(path)


# ── Evaluation (delegates every case to the existing QualificationRunner) ────────────────────


def _default_runner_factory(
    output_dir: str,
    fixture_module: Any = None,
    video_enabled: bool = True,
) -> Any:
    """Build the existing runner with the iteration catalog/generator; no cap/threshold overrides."""
    runner_cls = _qualification_module().QualificationRunner
    return runner_cls(
        output_dir=output_dir,
        case_catalog_fn=lambda: iteration_case_catalog(fixture_module),
        generate_case_fn=lambda case_id: generate_iteration_case(case_id, fixture_module),
        video_enabled=video_enabled,
    )


def _validate_summary(
    summary: Any,
    selection: Sequence[str],
) -> tuple[int, int, int]:
    """Validate the run summary counts; only fully-consistent, non-empty counts are accepted."""
    if not isinstance(summary, dict):
        raise IterationUsageError("invalid_iteration_counts")
    total = summary.get("total_cases")
    passed = summary.get("passed_cases")
    failed = summary.get("failed_cases")
    for value in (total, passed, failed):
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise IterationUsageError("invalid_iteration_counts")
    if total <= 0 or passed + failed != total or total != len(selection):
        raise IterationUsageError("invalid_iteration_counts")
    return total, passed, failed


def run_iteration(
    fixture_freeze_path: str,
    candidate_freeze_path: str,
    output_dir: str,
    case_ids: Optional[Sequence[str]] = None,
    video_enabled: bool = True,
    fixture_module: Any = None,
    provenance_fn: Optional[Callable[[], dict[str, Any]]] = None,
    runner_factory: Optional[Callable[..., Any]] = None,
) -> int:
    """Verify both freezes, delegate the run, re-verify, and persist an honest receipt.

    Exit: 0 full pass, 1 failure/no-go/drift, 3 partial pass (never a full qualification).
    """
    fixture_manifest, fixture_sha = read_freeze_file(fixture_freeze_path)
    candidate, candidate_sha = read_freeze_file(candidate_freeze_path)
    catalog_ids = [entry["id"] for entry in iteration_case_catalog(fixture_module)]
    if not catalog_ids:
        raise IterationUsageError("empty_iteration_catalog")
    explicit = case_ids is not None and len(case_ids) > 0
    selection = list(case_ids) if explicit else list(catalog_ids)
    if len(set(selection)) != len(selection) or any(cid not in set(catalog_ids) for cid in selection):
        raise IterationUsageError("invalid_selection")

    # Fail closed before any evaluation on a drifted fixture or candidate freeze.
    verify_iteration_freeze_manifest(fixture_manifest, fixture_module=fixture_module)
    verify_iteration_candidate_freeze(candidate, provenance_fn=provenance_fn)

    output = validate_safe_output_dir(output_dir)
    factory = runner_factory if runner_factory is not None else _default_runner_factory
    runner = factory(output, fixture_module=fixture_module, video_enabled=video_enabled)
    summary = runner.run_all(case_ids=selection if explicit else None)
    total, passed, failed = _validate_summary(summary, selection)

    # Re-verify the captured payloads plus this evaluator's own source after the run; drift must
    # never be published as a success, and the receipt keeps the hashes of the consumed bytes.
    fixture_ok = True
    code_ok = True
    try:
        verify_iteration_freeze_manifest(fixture_manifest, fixture_module=fixture_module)
    except Exception:
        fixture_ok = False
    try:
        verify_iteration_candidate_freeze(candidate, provenance_fn=provenance_fn)
    except Exception:
        code_ok = False

    full_catalog = not explicit
    verified = bool(fixture_ok and code_ok)
    selection_passes = failed == 0
    candidate_passes = bool(selection_passes and verified and full_catalog)
    receipt = {
        "context": RECEIPT_CONTEXT,
        "version": RECEIPT_VERSION,
        "fixture_freeze_sha256": fixture_sha,
        "candidate_freeze_sha256": candidate_sha,
        "evaluator_sha256": compute_file_sha256(os.path.abspath(__file__)),
        "scope": "full" if full_catalog else "partial",
        "selection": selection,
        "counts": {"total": total, "passed": passed, "failed": failed},
        "selection_passes": selection_passes,
        "candidate_passes": candidate_passes,
        "fixture_verified": fixture_ok,
        "code_verified": code_ok,
    }
    safe_write_json(os.path.join(output, RECEIPT_NAME), receipt, mode=FILE_MODE)
    if not verified or not selection_passes:
        return 1
    return 0 if full_catalog else 3


# ── CLI ──────────────────────────────────────────────────────────────────────────────────────


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Timelapse Stabilization Iteration Evaluator (TS-00 v2)")
    parser.add_argument("--list", action="store_true", help="List the frozen iteration catalog and exit.")
    parser.add_argument("--freeze-fixtures", type=str, default=None, help="Exclusively write the fixture freeze manifest.")
    parser.add_argument("--freeze-candidate", type=str, default=None, help="Exclusively write the candidate provenance freeze.")
    parser.add_argument("--fixture-freeze", type=str, default=None, help="Validated fixture freeze file (run mode).")
    parser.add_argument("--candidate-freeze", type=str, default=None, help="Validated candidate freeze file (run mode).")
    parser.add_argument("--output", type=str, default=None, help="New absolute private output root (run mode).")
    parser.add_argument("--case", action="append", dest="cases", default=None, help="Target case ID (repeatable).")
    parser.add_argument("--no-video", action="store_true", help="Skip video artifact encoding.")
    return parser.parse_args(argv)


def main(
    argv: Optional[Sequence[str]] = None,
    fixture_module: Any = None,
    provenance_fn: Optional[Callable[[], dict[str, Any]]] = None,
    runner_factory: Optional[Callable[..., Any]] = None,
) -> int:
    args = parse_args(argv)

    if args.list:
        for entry in iteration_case_catalog(fixture_module):
            print(f"{entry.get('id', '')} {entry.get('split', '')} {entry.get('family', '')} {entry.get('expected', '')}")
        return 0

    if args.freeze_fixtures:
        try:
            write_iteration_freeze(args.freeze_fixtures, build_iteration_freeze_manifest(fixture_module))
        except Exception as exc:
            sys.stderr.write(f"Iteration freeze error: {_safe_reason(exc)}\n")
            return 1
        return 0

    if args.freeze_candidate:
        try:
            write_iteration_freeze(args.freeze_candidate, build_iteration_candidate_freeze(provenance_fn))
        except Exception as exc:
            sys.stderr.write(f"Iteration freeze error: {_safe_reason(exc)}\n")
            return 1
        return 0

    if not (args.fixture_freeze and args.candidate_freeze and args.output):
        sys.stderr.write("Error: --fixture-freeze, --candidate-freeze, and --output are required to run\n")
        return 2

    try:
        return run_iteration(
            args.fixture_freeze,
            args.candidate_freeze,
            args.output,
            case_ids=args.cases,
            video_enabled=not args.no_video,
            fixture_module=fixture_module,
            provenance_fn=provenance_fn,
            runner_factory=runner_factory,
        )
    except IterationUsageError as exc:
        sys.stderr.write(f"Iteration usage error: {_safe_reason(exc)}\n")
        return 2
    except Exception as exc:
        sys.stderr.write(f"Iteration error: {_safe_reason(exc)}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
