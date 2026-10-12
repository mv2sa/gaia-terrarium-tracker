"""Tests for the thin frozen-V2 iteration evaluator (unit mocks only; no real freeze/eval)."""

from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import scripts.timelapse_stabilization_iteration as iteration
from scripts.ts00_io import safe_write_bytes

CORE = {"code_hashes": {"registration": "abc", "crossfit": "x"}, "profile": {"sha256": "def"}}
OTHER = {"code_hashes": {"registration": "changed"}, "profile": {"sha256": "def"}}


def fake_catalog(ids=("case_a", "case_b")):
    return [{"id": cid, "split": "heldout", "family": "translation", "expected": "align"} for cid in ids]


class FakeFixture:
    def __init__(self, catalog=None, verifier=None):
        self.catalog = catalog if catalog is not None else fake_catalog()
        self.verifier = verifier if verifier is not None else Mock(return_value=None)

    def iteration_case_catalog(self):
        return [dict(entry) for entry in self.catalog]

    def generate_iteration_case(self, case_id):
        return {"id": case_id, "frames": [1, 2, 3]}

    def build_iteration_freeze_manifest(self):
        return {
            "version": 1,
            "catalog": self.catalog,
            "cases": [{"id": c["id"], "frame_sha256": ["x"]} for c in self.catalog],
            "modules": {"stabilization_iteration_fixtures.py": "deadbeef"},
        }

    def verify_iteration_freeze_manifest(self, manifest):
        return self.verifier(manifest)


def write_freezes(tmp_path, fixture, name="freeze"):
    root = tmp_path / name
    root.mkdir()
    fixture_path = root / "fixture_freeze.json"
    candidate_path = root / "candidate_freeze.json"
    iteration.write_iteration_freeze(str(fixture_path), fixture.build_iteration_freeze_manifest())
    iteration.write_iteration_freeze(
        str(candidate_path),
        iteration.build_iteration_candidate_freeze(provenance_fn=lambda: CORE),
    )
    return str(fixture_path), str(candidate_path)


def runner_factory(summary):
    def factory(output_dir, fixture_module=None, video_enabled=True):  # noqa: ARG001
        runner = Mock()
        runner.run_all.return_value = summary
        return runner
    return factory


def read_receipt(output):
    return json.loads((Path(output) / iteration.RECEIPT_NAME).read_text())


def test_iteration_case_catalog_injected_is_copied_and_lazy(monkeypatch):
    fixture = FakeFixture()
    result = iteration.iteration_case_catalog(fixture_module=fixture)
    assert [c["id"] for c in result] == ["case_a", "case_b"]
    result[0]["id"] = "mutated"
    assert fixture.catalog[0]["id"] == "case_a"

    monkeypatch.setattr(importlib, "import_module", lambda name: fixture)
    assert iteration.iteration_case_catalog() == fixture.catalog


def test_generate_iteration_case_injected_and_lazy(monkeypatch):
    fixture = FakeFixture()
    assert iteration.generate_iteration_case("case_a", fixture_module=fixture)["id"] == "case_a"
    monkeypatch.setattr(importlib, "import_module", lambda name: fixture)
    assert iteration.generate_iteration_case("case_b")["id"] == "case_b"


def test_build_and_verify_freeze_manifest_injected_and_lazy(monkeypatch):
    fixture = FakeFixture()
    manifest = iteration.build_iteration_freeze_manifest(fixture_module=fixture)
    assert manifest["version"] == 1
    assert iteration.verify_iteration_freeze_manifest(manifest, fixture_module=fixture) is True
    fixture.verifier.assert_called_once_with(manifest)

    monkeypatch.setattr(importlib, "import_module", lambda name: fixture)
    assert iteration.build_iteration_freeze_manifest()["catalog"] == fixture.catalog
    assert iteration.verify_iteration_freeze_manifest(manifest) is True


def test_qualification_module_default_collector_and_candidate(monkeypatch):
    fake = SimpleNamespace(collect_provenance=lambda: CORE, QualificationRunner=Mock())
    monkeypatch.setitem(sys.modules, "scripts.timelapse_stabilization_qualification", fake)
    import scripts
    monkeypatch.setattr(scripts, "timelapse_stabilization_qualification", fake, raising=False)
    assert iteration._qualification_module() is fake
    assert iteration._collect_provenance() == CORE
    built = iteration.build_iteration_candidate_freeze()
    assert built["core_provenance"] == CORE
    assert iteration.verify_iteration_candidate_freeze(built) is True


def test_build_iteration_candidate_freeze_injected():
    built = iteration.build_iteration_candidate_freeze(provenance_fn=lambda: CORE)
    assert built["context"] == "ts00-candidate-v2" and built["version"] == 1
    assert built["core_provenance"] == CORE
    assert len(built["entrypoint_sha256"]) == 64


def test_verify_iteration_candidate_freeze_outcomes():
    good = iteration.build_iteration_candidate_freeze(provenance_fn=lambda: CORE)
    assert iteration.verify_iteration_candidate_freeze(good, provenance_fn=lambda: CORE) is True

    for bad in ["not_a_dict", {"context": "wrong", "version": 1}, {"context": "ts00-candidate-v2", "version": 2}]:
        with pytest.raises(ValueError, match="invalid_candidate_freeze"):
            iteration.verify_iteration_candidate_freeze(bad, provenance_fn=lambda: CORE)

    with pytest.raises(RuntimeError, match="candidate_provenance_changed"):
        iteration.verify_iteration_candidate_freeze(good, provenance_fn=lambda: OTHER)

    tampered = dict(good)
    tampered["entrypoint_sha256"] = "0" * 64
    with pytest.raises(RuntimeError, match="candidate_entrypoint_changed"):
        iteration.verify_iteration_candidate_freeze(tampered, provenance_fn=lambda: CORE)


def _stat_result_like(info, **overrides):
    fields = {
        "st_mode": info.st_mode, "st_ino": info.st_ino, "st_dev": info.st_dev, "st_nlink": info.st_nlink,
        "st_uid": info.st_uid, "st_gid": info.st_gid, "st_size": info.st_size,
        "st_atime": info.st_atime, "st_mtime": info.st_mtime, "st_ctime": info.st_ctime,
    }
    fields.update(overrides)
    return os.stat_result((
        fields["st_mode"], fields["st_ino"], fields["st_dev"], fields["st_nlink"], fields["st_uid"],
        fields["st_gid"], fields["st_size"], fields["st_atime"], fields["st_mtime"], fields["st_ctime"],
    ))


def test_read_freeze_file_rejects_unsafe_inputs(tmp_path, monkeypatch):
    with pytest.raises(ValueError, match="freeze_path_must_be_absolute"):
        iteration.read_freeze_file("")
    with pytest.raises(ValueError, match="freeze_path_must_be_absolute"):
        iteration.read_freeze_file("relative/x.json")
    with pytest.raises(ValueError, match="freeze_open_failed"):
        iteration.read_freeze_file(str(tmp_path / "missing.json"))

    target = tmp_path / "freeze.json"
    iteration.write_iteration_freeze(str(target), {"version": 1})

    symlink = tmp_path / "link.json"
    symlink.symlink_to(target)
    with pytest.raises(ValueError, match="freeze_symlink_forbidden"):
        iteration.read_freeze_file(str(symlink))

    directory = tmp_path / "adir"
    directory.mkdir()
    with pytest.raises(ValueError, match="freeze_must_be_private_regular"):
        iteration.read_freeze_file(str(directory))

    public = tmp_path / "public.json"
    iteration.write_iteration_freeze(str(public), {"version": 1})
    os.chmod(str(public), 0o644)
    with pytest.raises(ValueError, match="freeze_must_be_private_regular"):
        iteration.read_freeze_file(str(public))

    real_fstat = os.fstat
    monkeypatch.setattr(iteration.os, "fstat", lambda fd: _stat_result_like(real_fstat(fd), st_uid=99999))
    with pytest.raises(ValueError, match="freeze_must_be_private_regular"):
        iteration.read_freeze_file(str(target))
    monkeypatch.setattr(iteration.os, "fstat", real_fstat)

    linked = tmp_path / "linked.json"
    os.link(str(target), str(linked))
    with pytest.raises(ValueError, match="freeze_hardlink_forbidden"):
        iteration.read_freeze_file(str(linked))

    big = tmp_path / "big.json"
    safe_write_bytes(str(big), b"x" * (iteration.MAX_FREEZE_BYTES + 1))
    with pytest.raises(ValueError, match="freeze_too_large"):
        iteration.read_freeze_file(str(big))
    # Actual-stream oversize: the descriptor stat lies small, the read loop still rejects the bytes.
    monkeypatch.setattr(iteration.os, "fstat", lambda fd: _stat_result_like(real_fstat(fd), st_size=1))
    with pytest.raises(ValueError, match="freeze_too_large"):
        iteration.read_freeze_file(str(big))
    monkeypatch.setattr(iteration.os, "fstat", real_fstat)

    corrupt = tmp_path / "corrupt.json"
    safe_write_bytes(str(corrupt), b"{not json")
    with pytest.raises(ValueError, match="freeze_invalid_json"):
        iteration.read_freeze_file(str(corrupt))

    valid = tmp_path / "valid.json"
    iteration.write_iteration_freeze(str(valid), {"version": 1})
    data, digest = iteration.read_freeze_file(str(valid))
    assert data == {"version": 1}
    assert digest == iteration.compute_bytes_sha256(valid.read_bytes())


def test_read_freeze_file_binds_consumed_bytes(tmp_path):
    path = tmp_path / "bound.json"
    iteration.write_iteration_freeze(str(path), {"version": 1, "a": 1})
    original = path.read_bytes()
    data, digest = iteration.read_freeze_file(str(path))
    assert data == {"version": 1, "a": 1}
    assert digest == iteration.compute_bytes_sha256(original)

    replacement = tmp_path / "replacement.json"
    iteration.write_iteration_freeze(str(replacement), {"version": 2, "b": 2})
    os.replace(str(replacement), str(path))
    # The captured binding still describes the bytes that were consumed, not the swapped file.
    assert digest == iteration.compute_bytes_sha256(original)
    assert iteration.read_freeze_file(str(path))[1] != digest


def test_write_iteration_freeze_is_exclusive(tmp_path):
    path = tmp_path / "freeze.json"
    assert iteration.write_iteration_freeze(str(path), {"version": 1}) == str(path)
    assert (os.stat(str(path)).st_mode & 0o777) == 0o600
    with pytest.raises(FileExistsError):
        iteration.write_iteration_freeze(str(path), {"version": 2})


def test_default_runner_factory_uses_iteration_sources(monkeypatch):
    fixture = FakeFixture()
    recorded = {}

    def build_runner(**kwargs):
        recorded.update(kwargs)
        return "runner"

    monkeypatch.setattr(
        iteration,
        "_qualification_module",
        lambda: SimpleNamespace(QualificationRunner=lambda **kwargs: build_runner(**kwargs)),
    )
    runner = iteration._default_runner_factory("/tmp/out", fixture_module=fixture, video_enabled=False)
    assert runner == "runner"
    assert recorded["output_dir"] == "/tmp/out"
    assert recorded["video_enabled"] is False
    assert "rss_limit_bytes" not in recorded and "profile" not in recorded
    assert recorded["case_catalog_fn"]() == fixture.catalog
    assert recorded["generate_case_fn"]("case_a")["id"] == "case_a"


def test_run_iteration_full_success_writes_receipt(tmp_path):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out"
    code = iteration.run_iteration(
        fixture_path, candidate_path, str(output),
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 2, "failed_cases": 0}),
    )
    assert code == 0
    receipt = read_receipt(output)
    assert receipt["scope"] == "full"
    assert receipt["selection_passes"] is True and receipt["candidate_passes"] is True
    assert receipt["fixture_verified"] is True and receipt["code_verified"] is True
    assert receipt["counts"] == {"total": 2, "passed": 2, "failed": 0}
    assert len(receipt["fixture_freeze_sha256"]) == 64 and len(receipt["evaluator_sha256"]) == 64


def test_run_iteration_partial_pass_is_not_qualified(tmp_path):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out_partial_pass"
    code = iteration.run_iteration(
        fixture_path, candidate_path, str(output), case_ids=["case_a"], video_enabled=False,
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 1, "passed_cases": 1, "failed_cases": 0}),
    )
    assert code == 3
    receipt = read_receipt(output)
    assert receipt["scope"] == "partial" and receipt["selection"] == ["case_a"]
    assert receipt["selection_passes"] is True
    assert receipt["candidate_passes"] is False


def test_run_iteration_partial_no_go_and_empty_selection_normalization(tmp_path):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out_partial_fail"
    code = iteration.run_iteration(
        fixture_path, candidate_path, str(output), case_ids=["case_a"],
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 1, "passed_cases": 0, "failed_cases": 1}),
    )
    assert code == 1
    receipt = read_receipt(output)
    assert receipt["selection_passes"] is False and receipt["candidate_passes"] is False

    output_full = tmp_path / "out_norm"
    code_full = iteration.run_iteration(
        fixture_path, candidate_path, str(output_full), case_ids=[],
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 2, "failed_cases": 0}),
    )
    assert code_full == 0
    receipt_full = read_receipt(output_full)
    assert receipt_full["scope"] == "full" and receipt_full["selection"] == ["case_a", "case_b"]


def test_run_iteration_empty_catalog_and_selection_validation(tmp_path):
    empty = FakeFixture(catalog=[])
    empty_fixture, empty_candidate = write_freezes(tmp_path, empty, name="empty")
    with pytest.raises(iteration.IterationUsageError, match="empty_iteration_catalog"):
        iteration.run_iteration(empty_fixture, empty_candidate, str(tmp_path / "out_empty"), fixture_module=empty)

    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture, name="sel")
    with pytest.raises(iteration.IterationUsageError, match="invalid_selection"):
        iteration.run_iteration(fixture_path, candidate_path, str(tmp_path / "out_dup"),
                                case_ids=["case_a", "case_a"], fixture_module=fixture)
    with pytest.raises(iteration.IterationUsageError, match="invalid_selection"):
        iteration.run_iteration(fixture_path, candidate_path, str(tmp_path / "out_unknown"),
                                case_ids=["unknown"], fixture_module=fixture)


@pytest.mark.parametrize("summary", [
    "not_a_dict",
    {"total_cases": True, "passed_cases": 0, "failed_cases": 0},
    {"total_cases": -1, "passed_cases": 0, "failed_cases": 0},
    {"total_cases": 3, "passed_cases": 1, "failed_cases": 1},
    {"total_cases": 5, "passed_cases": 4, "failed_cases": 1},
])
def test_run_iteration_rejects_tampered_counts(tmp_path, summary):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    with pytest.raises(iteration.IterationUsageError, match="invalid_iteration_counts"):
        iteration.run_iteration(fixture_path, candidate_path, str(tmp_path / "out"), fixture_module=fixture,
                                provenance_fn=lambda: CORE, runner_factory=runner_factory(summary))


def test_run_iteration_post_run_fixture_drift_is_not_success(tmp_path):
    fixture = FakeFixture(verifier=Mock(side_effect=[None, ValueError("fixture drift")]))
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out_drift"
    code = iteration.run_iteration(
        fixture_path, candidate_path, str(output),
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 2, "failed_cases": 0}),
    )
    assert code == 1
    receipt = read_receipt(output)
    assert receipt["fixture_verified"] is False and receipt["code_verified"] is True
    assert receipt["candidate_passes"] is False


def test_run_iteration_post_run_code_drift_is_not_success(tmp_path):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out_code_drift"
    code = iteration.run_iteration(
        fixture_path, candidate_path, str(output),
        fixture_module=fixture, provenance_fn=Mock(side_effect=[CORE, OTHER]),
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 2, "failed_cases": 0}),
    )
    assert code == 1
    receipt = read_receipt(output)
    assert receipt["fixture_verified"] is True and receipt["code_verified"] is False
    assert receipt["candidate_passes"] is False


def test_run_iteration_receipt_hash_survives_input_deletion(tmp_path):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    consumed = iteration.compute_bytes_sha256(Path(fixture_path).read_bytes())
    output = tmp_path / "out_swap"

    def factory(output_dir, fixture_module=None, video_enabled=True):  # noqa: ARG001
        runner = Mock()

        def run_all(case_ids=None):  # noqa: ARG001
            os.remove(fixture_path)  # the consumed input disappears during the run
            return {"total_cases": 2, "passed_cases": 2, "failed_cases": 0}

        runner.run_all.side_effect = run_all
        return runner

    code = iteration.run_iteration(fixture_path, candidate_path, str(output),
                                   fixture_module=fixture, provenance_fn=lambda: CORE, runner_factory=factory)
    assert code == 0
    assert read_receipt(output)["fixture_freeze_sha256"] == consumed


def test_run_iteration_pre_run_drift_aborts_without_output(tmp_path, monkeypatch):
    broken = FakeFixture(verifier=Mock(side_effect=ValueError("fixture drift")))
    fixture_path, candidate_path = write_freezes(tmp_path, broken, name="drift")
    output = tmp_path / "out_abort"
    default_called = Mock()
    monkeypatch.setattr(iteration, "_default_runner_factory", default_called)

    with pytest.raises(ValueError, match="fixture drift"):
        iteration.run_iteration(fixture_path, candidate_path, str(output), fixture_module=broken)
    assert not output.exists()
    assert default_called.call_count == 0

    good = FakeFixture()
    good_fixture, _ = write_freezes(tmp_path, good, name="good")
    bad_candidate = tmp_path / "bad_candidate.json"
    iteration.write_iteration_freeze(str(bad_candidate), {"context": "wrong", "version": 1})
    with pytest.raises(ValueError, match="invalid_candidate_freeze"):
        iteration.run_iteration(good_fixture, str(bad_candidate), str(output), fixture_module=good)


def test_run_iteration_uses_default_factory_when_not_injected(tmp_path, monkeypatch):
    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)
    output = tmp_path / "out_default"
    runner = Mock()
    runner.run_all.return_value = {"total_cases": 2, "passed_cases": 2, "failed_cases": 0}
    seen = {}

    def default_factory(out_dir, fixture_module=None, video_enabled=True):
        seen["out"] = out_dir
        seen["video"] = video_enabled
        return runner

    monkeypatch.setattr(iteration, "_default_runner_factory", default_factory)
    code = iteration.run_iteration(fixture_path, candidate_path, str(output),
                                   fixture_module=fixture, provenance_fn=lambda: CORE)
    assert code == 0
    assert seen["out"] == str(output) and seen["video"] is True


def test_main_list_creates_nothing(tmp_path):
    fixture = FakeFixture()
    assert iteration.main(["--list"], fixture_module=fixture) == 0
    assert list(tmp_path.iterdir()) == []


def test_main_freeze_fixtures_and_errors(tmp_path, capsys):
    fixture = FakeFixture()
    target = tmp_path / "fixture_freeze.json"
    assert iteration.main(["--freeze-fixtures", str(target)], fixture_module=fixture) == 0
    assert json.loads(target.read_text())["version"] == 1

    broken = FakeFixture()
    broken.build_iteration_freeze_manifest = Mock(side_effect=ValueError("fixture too large"))
    target2 = tmp_path / "fixture_freeze2.json"
    assert iteration.main(["--freeze-fixtures", str(target2)], fixture_module=broken) == 1
    assert "Iteration freeze error" in capsys.readouterr().err
    assert not target2.exists()


def test_main_freeze_candidate_and_errors(tmp_path, capsys):
    target = tmp_path / "candidate_freeze.json"
    assert iteration.main(["--freeze-candidate", str(target)], provenance_fn=lambda: CORE) == 0
    assert json.loads(target.read_text())["context"] == "ts00-candidate-v2"

    def boom():
        raise RuntimeError("provenance unavailable")

    target2 = tmp_path / "candidate_freeze2.json"
    assert iteration.main(["--freeze-candidate", str(target2)], provenance_fn=boom) == 1
    assert "Iteration freeze error" in capsys.readouterr().err


def test_main_exit_codes_for_full_partial_failure_usage(tmp_path, capsys):
    assert iteration.main([]) == 2
    assert "required to run" in capsys.readouterr().err

    fixture = FakeFixture()
    fixture_path, candidate_path = write_freezes(tmp_path, fixture)

    assert iteration.main(
        ["--fixture-freeze", fixture_path, "--candidate-freeze", candidate_path,
         "--output", str(tmp_path / "out_full"), "--no-video"],
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 2, "failed_cases": 0}),
    ) == 0

    assert iteration.main(
        ["--fixture-freeze", fixture_path, "--candidate-freeze", candidate_path,
         "--output", str(tmp_path / "out_partial"), "--case", "case_a"],
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 1, "passed_cases": 1, "failed_cases": 0}),
    ) == 3

    assert iteration.main(
        ["--fixture-freeze", fixture_path, "--candidate-freeze", candidate_path,
         "--output", str(tmp_path / "out_fail")],
        fixture_module=fixture, provenance_fn=lambda: CORE,
        runner_factory=runner_factory({"total_cases": 2, "passed_cases": 1, "failed_cases": 1}),
    ) == 1

    empty = FakeFixture(catalog=[])
    empty_fixture, empty_candidate = write_freezes(tmp_path, empty, name="empty")
    assert iteration.main(
        ["--fixture-freeze", empty_fixture, "--candidate-freeze", empty_candidate,
         "--output", str(tmp_path / "out_empty")],
        fixture_module=empty, provenance_fn=lambda: CORE,
    ) == 2
    assert "usage error" in capsys.readouterr().err

    broken = FakeFixture(verifier=Mock(side_effect=ValueError("fixture drift")))
    broken_fixture, broken_candidate = write_freezes(tmp_path, broken, name="broken")
    assert iteration.main(
        ["--fixture-freeze", broken_fixture, "--candidate-freeze", broken_candidate,
         "--output", str(tmp_path / "out_exc")],
        fixture_module=broken, provenance_fn=lambda: CORE,
    ) == 1
    assert "Iteration error" in capsys.readouterr().err


def test_run_as_script_exits_with_usage(monkeypatch):
    import runpy

    monkeypatch.setattr(sys, "argv", [os.path.abspath(iteration.__file__)])
    with pytest.raises(SystemExit) as exc:
        runpy.run_path(os.path.abspath(iteration.__file__), run_name="__main__")
    assert exc.value.code == 2


def test_safe_reason_is_path_free():
    assert iteration._safe_reason(ValueError("freeze_too_large")) == "freeze_too_large"
    assert iteration._safe_reason(RuntimeError("/private/abs/path changed")) == "RuntimeError"
    assert iteration._safe_reason(ValueError("freeze manifest frame drift for case")) == "ValueError"
