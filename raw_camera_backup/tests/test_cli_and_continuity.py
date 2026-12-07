import contextlib
import hashlib
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from raw_camera_backup import cli, framing


class CliContinuityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.dest = self.root / "dest"
        self.source.mkdir(mode=0o700)
        self.dest.mkdir(mode=0o700)
        self.paths = [f"2024/01/02/cam-2024010203040{i}.jpg" for i in range(3)]
        for path, data in zip(self.paths[:2], (b"one", b"two")):
            self.write_frame(path, data)

    def tearDown(self):
        self.temp.cleanup()

    def write_frame(self, path, data):
        file = self.source / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)

    def call(self, *args, success=True):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = cli.main(list(args))
        self.assertEqual(result, 0 if success else 1, err.getvalue())
        return json.loads(out.getvalue() if success else err.getvalue())

    def backup(self, *options, success=True):
        return self.call("backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                         "--min-free-bytes", "0", "--min-free-inodes", "0", *options,
                         success=success)

    def test_lifecycle_status_scrub_and_removals(self):
        plan = self.backup("--dry-run")
        self.assertEqual(plan["resolved_mode"], "full")
        self.assertEqual(list(self.dest.iterdir()), [])
        first = self.backup()
        self.assertEqual(first["receipt"]["mode"], "full")
        second = self.backup()
        self.assertEqual(second["receipt"]["mode"], "incremental")
        self.assertEqual(second["receipt"]["payload_files_opened"], 0)
        self.assertEqual(second["receipt"]["transferred_files"], 0)
        added = self.paths[2]
        self.write_frame(added, b"new")
        third = self.backup()
        receipt = third["receipt"]
        self.assertEqual((receipt["transferred_files"], receipt["payload_files_opened"],
                          receipt["reused_files"]), (1, 1, 2))
        old_point = self.dest / third["publication"]["point_name"]
        old_file = old_point / "frames" / self.paths[0]
        source_file = self.source / self.paths[0]
        old_mtime = source_file.stat().st_mtime_ns
        source_file.write_bytes(b"ONE")
        os.utime(source_file, ns=(old_mtime, old_mtime))
        fourth = self.backup()
        new_file = self.dest / fourth["publication"]["point_name"] / "frames" / self.paths[0]
        self.assertEqual(old_file.read_bytes(), b"one")
        self.assertEqual(new_file.read_bytes(), b"ONE")
        self.assertNotEqual(old_file.stat().st_ino, new_file.stat().st_ino)
        self.assertEqual(new_file.stat().st_nlink, 1)
        (self.source / self.paths[1]).unlink()
        failure = self.backup(success=False)
        self.assertEqual(failure["code"], "SOURCE_FILES_REMOVED")
        fifth = self.backup("--allow-removals")
        self.assertEqual(fifth["receipt"]["removed_files"], 1)
        self.assertTrue((old_point / "frames" / self.paths[1]).exists())
        status = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status["verified_point_count"], 5)
        self.assertGreaterEqual(status["rpo_age_seconds"], 0)
        self.assertFalse(status["schedule_enabled"])
        self.assertIn("full_readback_scrub", status["bitrot_scrub_note"])
        self.assertIsInstance(status["pending_dirs"], list)
        verified = self.call("verify", "--dest", str(self.dest))
        self.assertTrue(verified["hashes_verified"])
        latest_file = self.dest / fifth["publication"]["point_name"] / "frames" / self.paths[0]
        mtime = latest_file.stat().st_mtime_ns
        with latest_file.open("r+b") as stream:
            stream.write(b"x")
        os.utime(latest_file, ns=(mtime, mtime))
        failure = self.call("verify", "--dest", str(self.dest), success=False)
        self.assertEqual(failure["code"], "INTEGRITY")

    def test_c12_bind_then_incremental(self):
        run = "3fb5a09d" + "0" * 24
        point = self.dest / ("point-" + run)
        point.mkdir(mode=0o700)
        files = []
        for path in self.paths[:2]:
            src = self.source / path
            target = point / "frames" / path
            cur = point
            for part in ("frames", *Path(path).parts[:-1]):
                cur = cur / part
                if not cur.exists():
                    cur.mkdir(mode=0o700)
            data = src.read_bytes()
            target.write_bytes(data)
            target.chmod(0o600)
            mtime = src.stat().st_mtime_ns
            os.utime(target, ns=(mtime, mtime))
            files.append({"path": path, "size": len(data), "mtime_ns": mtime,
                          "sha256": hashlib.sha256(data).hexdigest()})
        manifest = {"version": 1, "run_id": run, "inventory_ns": 1, "files": files}
        raw = framing.canonical_json(manifest)
        expected = point / "expected.json"
        expected.write_bytes(raw)
        expected.chmod(0o600)
        receipt = {"version": 1, "run_id": run, "status": "VERIFIED_AS_FOUND",
                   "inventory_ns": 1, "files": 2, "bytes": 6,
                   "manifest_sha256": hashlib.sha256(raw).hexdigest()}
        receipt_path = self.dest / ("receipt-" + run + ".json")
        receipt_path.write_bytes(framing.canonical_json(receipt))
        receipt_path.chmod(0o600)
        failure = self.backup("--mode", "incremental", success=False)
        self.assertEqual(failure["code"], "SOURCE_INDEX_MISSING")
        bound = self.backup()
        self.assertEqual(bound["receipt"]["mode"], "bind")
        self.assertEqual(bound["receipt"]["reused_files"], 2)
        self.assertEqual(bound["receipt"]["transferred_files"], 0)
        self.assertTrue((self.dest / bound["publication"]["point_name"] /
                         "source-index.json").is_file())
        incremental = self.backup()
        self.assertEqual(incremental["receipt"]["mode"], "incremental")
        self.assertEqual(incremental["receipt"]["payload_files_opened"], 0)

    def test_standalone_bundle(self):
        path = self.root / "c13.pyz"
        self.call("bundle", "--output", str(path))
        base = ["/usr/bin/python3", "-I", "-S", "-B", str(path)]
        status = subprocess.run(base + ["status", "--dest", str(self.dest)],
                                check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(status.stdout)["verified_point_count"], 0)
        backup = subprocess.run(base + ["backup", "--source-dir", str(self.source), "--dest",
                                        str(self.dest), "--min-free-bytes", "0",
                                        "--min-free-inodes", "0"],
                                check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(backup.stdout)["receipt"]["mode"], "full")
        scratch = self.root / "pyz_scratch"
        target = self.root / "pyz_target"
        scratch.mkdir(mode=0o700)
        target.mkdir(mode=0o755)
        target.chmod(0o755)
        staged = subprocess.run(base + ["restore-stage", "--dest", str(self.dest), "--scratch",
                                        str(scratch), "--min-free-bytes", "0",
                                        "--min-free-inodes", "0"],
                                check=True, capture_output=True, text=True)
        self.assertTrue(json.loads(staged.stdout)["hashes_verified"])
        verified = subprocess.run(base + ["restore-verify", "--scratch", str(scratch)],
                                  check=True, capture_output=True, text=True)
        self.assertTrue(json.loads(verified.stdout)["nlink_one_verified"])
        preview = subprocess.run(base + ["merge-preview", "--scratch", str(scratch),
                                         "--target", str(target)],
                                 check=True, capture_output=True, text=True)
        plan = json.loads(preview.stdout)
        self.assertTrue(plan["can_apply"])
        applied = subprocess.run(base + ["merge-apply", "--scratch", str(scratch), "--target",
                                         str(target), "--confirm-plan", plan["plan_sha256"],
                                         "--min-free-bytes", "0", "--min-free-inodes", "0"],
                                 check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(applied.stdout)["copied_files"], 2)
        self.assertEqual((target / self.paths[0]).read_bytes(), b"one")

    def test_cli_selection_and_modes(self):
        self.assertEqual(self.call("backup", success=False)["code"], "INVALID_ARGUMENT")
        for args in (("--max-files", "0"), ("--min-free-bytes", "-1"),
                     ("--wall-seconds", "no")):
            self.assertEqual(self.backup(*args, success=False)["code"], "INVALID_ARGUMENT")
        for mode in ("bind", "incremental"):
            self.assertEqual(self.backup("--mode", mode, success=False)["code"],
                             "BASE_POINT_NOT_FOUND")
        for run in ("bad", "f" * 32):
            self.assertEqual(self.backup("--base-point", run, success=False)["code"],
                             "BASE_POINT_NOT_FOUND")
        self.assertEqual(self.call("verify", "--dest", str(self.dest), "--all",
                                   success=False)["code"], "BASE_POINT_NOT_FOUND")
        self.assertEqual(self.call("verify", "--dest", str(self.dest), success=False)["code"],
                         "BASE_POINT_NOT_FOUND")
        first = self.backup()
        second = self.backup("--mode", "full")
        self.assertIsNone(second["receipt"]["base_run_id"])
        run = first["receipt"]["run_id"]
        selected = self.backup("--base-point", run, "--dry-run")
        self.assertEqual(selected["base_run_id"], run)
        result = self.call("verify", "--dest", str(self.dest), "--point", run,
                           "--metadata-only")
        self.assertFalse(result["hashes_verified"])
        self.assertEqual(len(self.call("verify", "--dest", str(self.dest),
                                       "--all")["verified_points"]), 2)

    def test_registry_ssh_witness_and_entrypoint(self):
        registry = self.root / "registry.json"
        registry.write_text('{"terrariums":[{"id":"x","camera_prefix":"a"}]}')
        self.assertEqual(self.backup("--registry-file", str(registry), "--dry-run")["resolved_mode"],
                         "full")
        failure = self.call("backup", "--source-ssh", "example", "--dest", str(self.dest),
                            "--registry-file", str(registry), "--min-free-bytes", "0",
                            "--min-free-inodes", "0", success=False)
        self.assertEqual(failure["code"], "INVALID_ARGUMENT")
        session = MagicMock()
        session.__enter__.return_value = session
        session.plan.return_value = {"mode": "full"}
        with patch.object(cli.transport, "SshSourceSession", return_value=session) as factory:
            result = self.call("backup", "--source-ssh", "example", "--dest", str(self.dest),
                               "--min-free-bytes", "0", "--min-free-inodes", "0", "--dry-run",
                               "--port", "22", "--batch", "--forced-command")
            self.assertEqual(result["resolved_mode"], "full")
            self.assertEqual(factory.call_args.kwargs["port"], 22)
        with cli.admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                             min_free_inodes=0) as guard:
            info = cli.admission.find_mount_for_fd(guard._dest_fd)
        witness = {key: info[key] for key in cli.admission._WITNESS_KEYS}
        witness_file = self.root / "witness.json"
        witness_file.write_bytes(framing.canonical_json(witness))
        witness_file.chmod(0o600)
        self.assertTrue(self.backup("--mount-witness-file", str(witness_file), "--dry-run")["ok"])
        from raw_camera_backup import dispatch_ssh
        with patch.object(dispatch_ssh, "main", return_value=7) as serve:
            self.assertEqual(cli.main(["source-serve", "abc"]), 7)
            serve.assert_called_once_with(["abc"])
        with patch.object(sys, "argv", ["raw_camera_backup", "status", "--dest", str(self.dest)]):
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(SystemExit) as cm:
                    runpy.run_module("raw_camera_backup", run_name="__main__")
            self.assertEqual(cm.exception.code, 0)

    def test_bounded_input_and_safe_errors(self):
        file = self.root / "data"
        file.write_bytes(b"abc")
        file.chmod(0o644)
        for kwargs in ({"private": True}, {"limit": 1}):
            with self.assertRaises(cli.CliError):
                cli._read_bounded(str(file), **kwargs)
        with patch.object(cli, "_status", side_effect=RuntimeError("secret")):
            result = self.call("status", "--dest", str(self.dest), success=False)
            self.assertEqual(result["code"], "OPERATION_FAILED")
        with patch.object(cli.receiver, "verify_point", return_value={
                "run_id": "bad", "manifest_sha256": "bad"}):
            self.backup()
            self.assertEqual(self.call("verify", "--dest", str(self.dest),
                                       success=False)["code"], "INTEGRITY")

    def test_branch_boundaries(self):
        file = self.root / "growing"
        file.write_bytes(b"x")
        with patch.object(cli.os, "read", side_effect=[b"xxxx", b""]):
            with self.assertRaises(cli.CliError):
                cli._read_bounded(file, limit=2)
        self.assertEqual(cli._selected([{"run_id": "a" * 32}, {"run_id": "b" * 32}],
                                      "b" * 32)["run_id"], "b" * 32)
        with patch.object(cli.os, "write", return_value=0):
            self.assertEqual(self.call("bundle", "--output", str(self.root / "bad.pyz"),
                                       success=False)["code"], "WRITE_FAILED")
        error = RuntimeError()
        error.code = "bad secret"
        with patch.object(cli, "_status", side_effect=error):
            self.assertEqual(self.call("status", "--dest", str(self.dest),
                                       success=False)["code"], "OPERATION_FAILED")

    def test_overlap_refused_before_lock(self):
        nested = self.source / "destination"
        nested.mkdir(mode=0o700)
        for dest in (self.source, nested):
            result = self.call("backup", "--source-dir", str(self.source), "--dest", str(dest),
                               success=False)
            self.assertEqual(result["code"], "SOURCE_DEST_OVERLAP")
            self.assertFalse((dest / ".c13-backup.lock").exists())

    def test_shrink_reference_full_stale_and_dry_run(self):
        old = self.backup()["receipt"]["run_id"]
        self.write_frame(self.paths[2], b"new")
        self.backup()
        (self.source / self.paths[2]).unlink()
        for opts in (("--mode", "full"), ("--base-point", old),
                     ("--mode", "full", "--dry-run"), ("--base-point", old, "--dry-run")):
            self.assertEqual(self.backup(*opts, success=False)["code"], "SOURCE_FILES_REMOVED")
            if "--dry-run" in opts:
                self.assertTrue(self.backup(*opts, "--allow-removals")["ok"])
        self.assertEqual(self.backup("--mode", "full", "--allow-removals")["receipt"]
                         ["removed_files"], 1)

    def test_corrupt_points_refused_and_ordering(self):
        first = self.backup()
        second = self.backup()
        r1 = self.dest / first["publication"]["receipt_name"]
        r2 = self.dest / second["publication"]["receipt_name"]
        a, b = json.loads(r1.read_bytes()), json.loads(r2.read_bytes())
        a["published_ns"], a["inventory_ns"] = 10, 100000
        b["published_ns"], b["inventory_ns"] = 20, 1
        r1.write_bytes(framing.canonical_json(a))
        r2.write_bytes(framing.canonical_json(b))
        status = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status["latest_point"]["run_id"], b["run_id"])
        point = self.dest / second["publication"]["point_name"]
        for path in (r2, point / "expected.json", point / "source-index.json"):
            original = path.read_bytes()
            path.unlink()
            status = self.call("status", "--dest", str(self.dest))
            self.assertIn(b["run_id"], [item["run_id"] for item in status["corrupt_points"]])
            for options in (("--all",), ("--point", b["run_id"])):
                self.assertEqual(self.call("verify", "--dest", str(self.dest), *options,
                                           success=False)["code"], "INTEGRITY")
            path.write_bytes(original)
            path.chmod(0o600)
        index = point / "source-index.json"
        index.write_bytes(b"corrupt")
        status = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status["verified_point_count"], 1)
        self.assertEqual(status["corrupt_points"][0]["run_id"], b["run_id"])
        self.assertEqual(self.call("verify", "--dest", str(self.dest), "--all",
                                   success=False)["code"], "INTEGRITY")
        self.assertEqual(self.backup("--dry-run", success=False)["code"], "INTEGRITY")

    def test_c12_incremental_continuity(self):
        run = "c" * 32
        point = self.dest / ("point-" + run)
        point.mkdir(mode=0o700)
        expected_files, index_files = [], []
        for path in self.paths[:2]:
            src = self.source / path
            st = src.stat()
            data = src.read_bytes()
            target = point / "frames" / path
            target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            for parent in (point / "frames", point / "frames" / "2024",
                           point / "frames" / "2024/01", target.parent):
                parent.chmod(0o700)
            target.write_bytes(data)
            target.chmod(0o600)
            os.utime(target, ns=(st.st_mtime_ns, st.st_mtime_ns))
            item = {"path": path, "size": st.st_size, "mtime_ns": st.st_mtime_ns,
                    "sha256": hashlib.sha256(data).hexdigest()}
            expected_files.append(item)
            index_files.append({**item, "ctime_ns": st.st_ctime_ns, "dev": st.st_dev,
                                "ino": st.st_ino, "uid": st.st_uid, "mode": st.st_mode,
                                "disposition": "transfer"})
        manifest = {"version": 1, "run_id": run, "inventory_ns": 1, "files": expected_files}
        index = {"version": 1, "run_id": run, "mode": "incremental", "inventory_ns": 1,
                 "files": index_files, "stats": {"payload_files_opened": 2,
                 "source_payload_bytes_read": 12, "wire_payload_bytes_sent": 6,
                 "unchanged_reused_files": 0, "transferred_files": 2, "total_files": 2}}
        raw, index_raw = framing.canonical_json(manifest), framing.canonical_json(index)
        for name, data in (("expected.json", raw), ("source-index.json", index_raw)):
            file = point / name
            file.write_bytes(data)
            file.chmod(0o600)
        receipt = {"version": 1, "run_id": run, "status": "VERIFIED_INCREMENTAL_POINT",
                   "session_id": "2" * 32, "baseline_run_id": "1" * 32,
                   "requires_successful_exit": True, "inventory_ns": 1, "files": 2, "bytes": 6,
                   "manifest_sha256": hashlib.sha256(raw).hexdigest(),
                   "source_index_sha256": hashlib.sha256(index_raw).hexdigest()}
        receipt_path = self.dest / ("receipt-" + run + ".json")
        receipt_path.write_bytes(framing.canonical_json(receipt))
        receipt_path.chmod(0o600)
        opened = []
        original_open = os.open
        def spy(path, flags, *args, **kwargs):
            if str(path).endswith(".jpg") and kwargs.get("dir_fd") is not None:
                parent = os.readlink(f"/proc/self/fd/{kwargs['dir_fd']}")
                if parent.startswith(str(self.source) + "/"):
                    opened.append(path)
            return original_open(path, flags, *args, **kwargs)
        with patch.object(os, "open", side_effect=spy):
            result = self.backup()
        self.assertEqual(result["receipt"]["mode"], "incremental")
        self.assertEqual(result["receipt"]["payload_files_opened"], 0)
        self.assertEqual(result["receipt"]["source_payload_bytes_read"], 0)
        self.assertEqual(result["receipt"]["transferred_bytes"], 0)
        self.assertEqual(opened, [])

    def test_publication_recovery_and_bare_verify(self):
        self.backup()
        newer = self.backup()
        run = newer["receipt"]["run_id"]
        receipt = self.dest / newer["publication"]["receipt_name"]
        pending = self.dest / ("pending-receipt-" + run + ".json")
        receipt.rename(pending)
        status = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status["incomplete_publications"][0]["run_id"], run)
        self.assertEqual(self.backup(success=False)["code"], "INCOMPLETE_PUBLICATION")
        self.assertEqual(self.call("verify", "--dest", str(self.dest), success=False)["code"],
                         "INTEGRITY")
        self.assertEqual(self.call("recover-publication", "--dest", str(self.dest),
                                   "--point", "f" * 32, success=False)["code"],
                         "NO_INCOMPLETE_PUBLICATION")
        result = self.call("recover-publication", "--dest", str(self.dest), "--point", run)
        self.assertEqual(result["recovered"][0]["run_id"], run)
        self.assertTrue(receipt.exists())
        self.assertTrue(self.call("verify", "--dest", str(self.dest))["ok"])
        self.assertTrue(self.backup()["ok"])
        receipt.unlink()
        self.assertEqual(self.call("verify", "--dest", str(self.dest), success=False)["code"],
                         "INTEGRITY")

    def test_monotonic_sequence_on_clock_rollback(self):
        first = self.backup()
        self.write_frame(self.paths[2], b"new")
        with patch.object(cli.time, "time_ns", return_value=1):
            second = self.backup()
        self.assertEqual(second["receipt"]["published_seq"],
                         first["receipt"]["published_seq"] + 1)
        latest = self.call("status", "--dest", str(self.dest))["latest_point"]
        self.assertEqual(latest["run_id"], second["receipt"]["run_id"])
        (self.source / self.paths[2]).unlink()
        self.assertEqual(self.backup(success=False)["code"], "SOURCE_FILES_REMOVED")

    def test_bind_mount_subdirectory_overlap(self):
        def witness(fd, **kwargs):
            path = os.readlink(f"/proc/self/fd/{fd}")
            return {"root": "/vol/cam" if path == str(self.source) else "/vol/cam/2024/01",
                    "mount_point": path, "major_minor": "8:1"}
        with patch.object(cli.admission, "find_mount_for_fd", side_effect=witness):
            self.assertEqual(self.backup(success=False)["code"], "SOURCE_DEST_OVERLAP")
        self.assertFalse((self.dest / ".c13-backup.lock").exists())

    def test_c14_cli_restore_and_merge_commands(self):
        first = self.backup()
        scratch = self.root / "c14_scratch"
        target = self.root / "c14_target"
        scratch.mkdir(mode=0o700)
        target.mkdir(mode=0o755)
        target.chmod(0o755)
        staged = self.call("restore-stage", "--dest", str(self.dest), "--scratch", str(scratch),
                           "--point", first["receipt"]["run_id"], "--min-free-bytes", "0",
                           "--min-free-inodes", "0")
        self.assertTrue(staged["ok"])
        self.assertTrue(staged["disjoint_inodes_verified"])
        meta = self.call("restore-verify", "--scratch", str(scratch), "--metadata-only")
        self.assertFalse(meta["hashes_verified"])
        full = self.call("restore-verify", "--scratch", str(scratch))
        self.assertTrue(full["hashes_verified"])
        preview = self.call("merge-preview", "--scratch", str(scratch), "--target", str(target))
        summary_only = self.call("merge-preview", "--scratch", str(scratch), "--target",
                                 str(target), "--summary-only")
        self.assertEqual(preview["plan_sha256"], summary_only["plan_sha256"])
        self.assertEqual(self.call("merge-apply", "--scratch", str(scratch), "--target",
                                   str(target), "--min-free-bytes", "0", "--min-free-inodes", "0",
                                   success=False)["code"], "CONFIRMATION_REQUIRED")
        applied = self.call("merge-apply", "--scratch", str(scratch), "--target", str(target),
                            "--confirm-plan", preview["plan_sha256"], "--min-free-bytes", "0",
                            "--min-free-inodes", "0")
        self.assertEqual(applied["copied_files"], 2)
        self.assertEqual(applied["overwritten_files"], 0)
        self.assertEqual((target / self.paths[0]).read_bytes(), b"one")
        self.assertEqual((target / self.paths[1]).read_bytes(), b"two")
