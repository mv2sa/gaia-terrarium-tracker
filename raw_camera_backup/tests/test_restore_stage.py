import contextlib
import errno
import fcntl
import hashlib
import io
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from raw_camera_backup import admission, cli, framing, receiver, restore_stage as restore


class RestoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.dest, self.scratch, self.source = (self.root / n for n in ("dest", "scratch", "source"))
        for path in (self.dest, self.scratch, self.source):
            path.mkdir(mode=0o700)
        self.rel = "2024/01/02/cam-20240102030400.jpg"
        frame = self.source / self.rel
        frame.parent.mkdir(parents=True)
        frame.write_bytes(b"frame data")

    def tearDown(self):
        self.tmp.cleanup()

    def backup(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(["backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                           "--min-free-bytes", "0", "--min-free-inodes", "0"])
        self.assertEqual(rc, 0, err.getvalue())
        return json.loads(out.getvalue())["receipt"]["run_id"]

    def stage(self, **kwargs):
        return restore.stage_restore(str(self.dest), str(self.scratch), min_free_bytes=0,
                                     min_free_inodes=0, **kwargs)

    def verify(self, **kwargs):
        return restore.verify_scratch_restore(str(self.scratch), **kwargs)

    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(restore.RestoreError) as cm:
            fn(*args, **kwargs)
        self.assertEqual(cm.exception.code, code)

    def snapshot(self):
        return {str(p.relative_to(self.dest)): receiver.object_key(p.stat())
                for p in [self.dest, *self.dest.rglob("*")]}

    def test_full_and_incremental_read_only(self):
        first, second = self.backup(), self.backup()
        (self.dest / ".c13-backup.lock").unlink()
        before = self.snapshot()
        for run in (first, second):
            result = self.stage(point=run)
            src = self.dest / ("point-" + run) / "frames" / self.rel
            dst = self.scratch / ("point-" + run) / "frames" / self.rel
            self.assertEqual(src.stat().st_nlink, 2)
            self.assertEqual(dst.stat().st_nlink, 1)
            self.assertNotEqual((src.stat().st_dev, src.stat().st_ino),
                                (dst.stat().st_dev, dst.stat().st_ino))
            self.assertEqual(src.read_bytes(), dst.read_bytes())
            self.assertEqual(src.stat().st_mtime_ns, dst.stat().st_mtime_ns)
            self.assertEqual(self.snapshot(), before)
            self.assertTrue(result["hashes_verified"])
            self.assertTrue(self.verify()["hashes_verified"])
            self.assertFalse(self.verify(check_hashes=False)["hashes_verified"])
            import shutil
            shutil.rmtree(self.scratch)
            self.scratch.mkdir(mode=0o700)

    def c12(self, run, status):
        point = self.dest / ("point-" + run)
        target = point / "frames" / self.rel
        target.parent.mkdir(parents=True, mode=0o700)
        for p in (point, point / "frames", point / "frames/2024", point / "frames/2024/01"):
            p.chmod(0o700)
        target.write_bytes(b"data")
        target.chmod(0o600)
        item = {"path": self.rel, "size": 4, "mtime_ns": target.stat().st_mtime_ns,
                "sha256": hashlib.sha256(b"data").hexdigest()}
        manifest = {"version": 1, "run_id": run, "inventory_ns": 1, "files": [item]}
        raw = framing.canonical_json(manifest)
        (point / "expected.json").write_bytes(raw)
        (point / "expected.json").chmod(0o600)
        receipt = {"run_id": run, "status": status, "inventory_ns": 1, "files": 1,
                   "bytes": 4, "manifest_sha256": hashlib.sha256(raw).hexdigest()}
        if status != "VERIFIED_AS_FOUND":
            index = framing.canonical_json({"version": 1, "run_id": run})
            (point / "source-index.json").write_bytes(index)
            (point / "source-index.json").chmod(0o600)
            receipt["source_index_sha256"] = hashlib.sha256(index).hexdigest()
        f = self.dest / ("receipt-" + run + ".json")
        f.write_bytes(framing.canonical_json(receipt))
        f.chmod(0o600)

    def test_c12_selection_corrupt_and_incomplete(self):
        a, b = "a" * 32, "b" * 32
        self.c12(a, "VERIFIED_AS_FOUND")
        self.c12(b, "VERIFIED_INCREMENTAL_POINT")
        (self.dest / ("receipt-" + b + ".json")).write_bytes(b"bad")
        self.error("INTEGRITY", self.stage)
        self.error("INTEGRITY", self.stage, point=b)
        self.error("POINT_NOT_FOUND", self.stage, point="bad")
        self.assertEqual(self.stage(point=a)["source_status"], "VERIFIED_AS_FOUND")
        self.assertEqual(self.verify()["run_id"], a)

    def test_c12_incremental(self):
        self.c12("b" * 32, "VERIFIED_INCREMENTAL_POINT")
        self.assertEqual(self.stage()["source_status"], "VERIFIED_INCREMENTAL_POINT")

    def test_verify_rejects_changes(self):
        run = self.backup()
        self.stage()
        frame = self.scratch / ("point-" + run) / "frames" / self.rel
        mtime = frame.stat().st_mtime_ns
        frame.write_bytes(b"X" * frame.stat().st_size)
        os.utime(frame, ns=(mtime, mtime))
        self.error("INTEGRITY", self.verify)
        self.assertTrue(self.verify(check_hashes=False)["ok"])
        frame.write_bytes(b"frame data")
        os.utime(frame, ns=(mtime, mtime))
        link = self.root / "link"
        os.link(frame, link)
        self.error("INTEGRITY", self.verify, check_hashes=False)
        link.unlink()
        stray = self.scratch / "stray"
        stray.touch()
        self.error("INTEGRITY", self.verify)
        stray.unlink()
        pending = self.scratch / "pending-restore-test"
        pending.touch()
        self.error("SCRATCH_INCOMPLETE", self.verify)
        pending.unlink()
        receipt = self.scratch / restore.RESTORE_RECEIPT_FILENAME
        obj = json.loads(receipt.read_bytes())
        obj["hashes_verified"] = 1
        receipt.write_bytes(framing.canonical_json(obj))
        self.error("INTEGRITY", self.verify)
        receipt.unlink()
        self.error("SCRATCH_INCOMPLETE", self.verify)

    def test_roots_locks_and_limits(self):
        self.error("DEST_SCRATCH_OVERLAP", restore.stage_restore, str(self.dest), str(self.dest))
        nested = self.dest / "nested"
        nested.mkdir(mode=0o700)
        self.error("DEST_SCRATCH_OVERLAP", restore.stage_restore, str(self.dest), str(nested))
        alias = self.root / "alias"
        alias.symlink_to(self.dest)
        self.error("INVALID_INPUT", restore.check_no_overlap, str(alias), str(self.scratch))
        self.error("INVALID_INPUT", restore.check_no_overlap, "relative", str(self.scratch))
        self.error("INVALID_INPUT", self.stage, max_files=True)
        self.error("INVALID_INPUT", self.stage, max_bytes=-1)
        (self.scratch / "stray").touch()
        self.error("SCRATCH_NOT_EMPTY", self.stage)
        self.assertFalse((self.scratch / restore.RESTORE_LOCK_FILENAME).exists())
        (self.scratch / "stray").unlink()
        lock = self.scratch / restore.RESTORE_LOCK_FILENAME
        lock.touch(mode=0o644)
        lock.chmod(0o644)
        self.error("UNSAFE_LOCK", self.stage)
        lock.chmod(0o600)
        with lock.open("r+b") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.error("SCRATCH_BUSY", self.stage)
        self.scratch.chmod(0o755)
        self.error("UNSAFE_DESTINATION", self.stage)

    def test_nested_mounts_and_bind_alias(self):
        mountinfo = self.root / "mountinfo"
        mountinfo.write_text(f"1 0 8:1 / {self.dest}/nested rw - ext4 /dev/x rw\n")
        self.error("NESTED_MOUNT", restore.check_no_nested_mounts, str(self.dest), 1,
                   mountinfo_path=str(mountinfo))
        mountinfo.write_text("bad\n")
        self.error("INVALID_INPUT", restore.check_no_nested_mounts, str(self.dest), 1,
                   mountinfo_path=str(mountinfo))
        with patch.object(admission, "mount_relative_path",
                          side_effect=[("8:1", "/a"), ("8:1", "/a/b")]):
            self.error("ROOT_OVERLAP", restore.check_no_overlap, str(self.dest), str(self.scratch))

    def test_failures_leave_no_receipt(self):
        self.backup()
        self.error("ALLOCATION_CAP", self.stage, max_allocated_bytes=0)
        self.error("INSUFFICIENT_SPACE", restore.stage_restore, str(self.dest), str(self.scratch),
                   min_free_bytes=10**30, min_free_inodes=0)
        self.error("DEADLINE_EXCEEDED", self.stage, deadline=time.monotonic() - 1)
        self.error("INTEGRITY", self.stage, max_bytes=0)
        self.assertFalse((self.scratch / restore.RESTORE_RECEIPT_FILENAME).exists())

    def test_source_bitrot_and_extra_file(self):
        run = self.backup()
        point = self.dest / ("point-" + run)
        frame = point / "frames" / self.rel
        mtime = frame.stat().st_mtime_ns
        frame.write_bytes(b"X" * frame.stat().st_size)
        os.utime(frame, ns=(mtime, mtime))
        self.error("INTEGRITY", self.stage)
        self.error("SCRATCH_NOT_EMPTY", self.stage)

    def test_selection_and_result_boundaries(self):
        self.error("POINT_NOT_FOUND", self.stage)
        self.c12("a" * 32, "VERIFIED_AS_FOUND")
        self.error("POINT_NOT_FOUND", self.stage, point="b" * 32)
        self.error("INTEGRITY", restore._check_result, {}, "a", "b", 1, 2)
        with patch.object(admission, "mount_relative_path", side_effect=OSError):
            self.error("INVALID_INPUT", restore.check_no_overlap, str(self.dest), str(self.scratch))
        with patch.object(restore, "_stage_locked", side_effect=OSError(errno.ENOSPC, "no space")):
            self.error("INSUFFICIENT_SPACE", self.stage)
        with patch.object(restore, "_stage_locked", side_effect=OSError(errno.EIO, "io")):
            self.error("WRITE_FAILED", self.stage)
        with patch.object(restore, "_stage_locked", side_effect=ValueError("bad")):
            self.error("INVALID_INPUT", self.stage)

    def test_receipt_schema_and_publication(self):
        self.backup()
        self.stage()
        path = self.scratch / restore.RESTORE_RECEIPT_FILENAME
        original = json.loads(path.read_bytes())
        for key, value in (("version", True), ("status", "bad"), ("source_status", "bad"),
                           ("restore_id", "bad"), ("run_id", None), ("manifest_sha256", "bad"),
                           ("manifest_sha256", "f" * 64), ("files", True), ("bytes", -1),
                           ("source_dest_key", [True, 1]), ("staged_ns", -1),
                           ("source_dest_ancestors", []), ("source_dest_mount_major_minor", ""),
                           ("source_dest_mount_relpath_sha256", "bad"),
                           ("source_dest_mount_prefix_sha256s", [])):
            bad = {**original, key: value}
            path.write_bytes(framing.canonical_json(bad))
            self.error("INTEGRITY", self.verify)
        path.write_bytes(b"{}")
        self.error("INTEGRITY", self.verify)
        path.write_bytes(b"not-json")
        self.error("INTEGRITY", self.verify)
        path.write_bytes(framing.canonical_json(original))
        point = self.scratch / ("point-" + original["run_id"])
        stray_in_point = point / "stray.txt"
        stray_in_point.touch()
        self.error("INTEGRITY", self.verify)
        stray_in_point.unlink()
        real_rp = receiver._read_private
        rp_calls = 0
        def second_bad_read(*args, **kwargs):
            nonlocal rp_calls
            rp_calls += 1
            return b"{}" if rp_calls == 2 else real_rp(*args, **kwargs)
        with patch.object(receiver, "_read_private", side_effect=second_bad_read):
            self.error("INTEGRITY", self.verify)
        self.assertTrue(self.verify(allow_journal=False)["ok"])
        journal = self.scratch / restore.MERGE_JOURNAL_FILENAME
        journal.touch()
        journal.chmod(0o600)
        self.assertTrue(self.verify()["ok"])
        journal.chmod(0o644)
        self.error("INTEGRITY", self.verify)
        journal.chmod(0o600)
        self.error("INTEGRITY", self.verify, allow_journal=False)
        journal.unlink()
        journal.symlink_to(path)
        self.error("INTEGRITY", self.verify)
        journal.unlink()
        point = self.scratch / ("point-" + original["run_id"])
        point.rename(self.root / "moved")
        self.error("SCRATCH_INCOMPLETE", self.verify)

    def test_point_metadata_mismatch(self):
        self.backup()
        with admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                        min_free_inodes=0) as guard:
            selected = guard.inspect_points()["verified"][-1]
            for key in ("manifest_sha256", "source_index_sha256"):
                bad = {**selected, key: "f" * 64}
                self.error("INTEGRITY", restore._point_data, guard, bad, 100, 1000)

    def test_mid_copy_mutation_and_stray_backup(self):
        run = self.backup()
        frame = self.dest / ("point-" + run) / "frames" / self.rel
        original_write = receiver._write_all
        changed = []
        def mutate(fd, data):
            original_write(fd, data)
            if os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg") and not changed:
                changed.append(True)
                frame.write_bytes(b"X" * frame.stat().st_size)
        with patch.object(receiver, "_write_all", side_effect=mutate):
            self.error("SOURCE_CHANGED", self.stage)
        self.error("SCRATCH_NOT_EMPTY", self.stage)
        import shutil
        shutil.rmtree(self.scratch)
        self.scratch.mkdir(mode=0o700)
        frame.write_bytes(b"frame data")
        # Restore the manifest mtime after changing the backup frame.
        manifest = json.loads((self.dest / ("point-" + run) / "expected.json").read_bytes())
        mtime = manifest["files"][0]["mtime_ns"]
        os.utime(frame, ns=(mtime, mtime))
        real_read = os.read
        def growing_read(fd, size):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg"):
                return b"x" * 100
            return real_read(fd, size)
        with patch.object(restore.os, "read", side_effect=growing_read):
            self.error("SOURCE_CHANGED", self.stage)
        shutil.rmtree(self.scratch)
        self.scratch.mkdir(mode=0o700)
        (frame.parent / "extra").write_bytes(b"extra")
        self.error("INTEGRITY", self.stage)

    def test_inventory_receipt_mismatch(self):
        self.backup()
        self.stage()
        path = self.scratch / restore.RESTORE_RECEIPT_FILENAME
        obj = json.loads(path.read_bytes())
        obj["inventory_ns"] += 1
        path.write_bytes(framing.canonical_json(obj))
        self.error("INTEGRITY", self.verify)

    def test_incomplete_publication_and_selected_point(self):
        a, b = self.backup(), self.backup()
        receipt = self.dest / ("receipt-" + b + ".json")
        receipt.rename(self.dest / ("pending-receipt-" + b + ".json"))
        self.error("INTEGRITY", self.stage)
        self.error("INTEGRITY", self.stage, point=b)
        self.assertEqual(self.stage(point=a)["run_id"], a)

    def test_mount_rejections_and_dirty_failure(self):
        self.backup()
        actual = restore.check_no_nested_mounts
        def reject_dest(path, mount, **kwargs):
            if path == str(self.dest):
                raise restore.RestoreError(kwargs["error_code"])
            return actual(path, mount, **kwargs)
        def reject_scratch(path, mount, **kwargs):
            if path == str(self.scratch):
                raise restore.RestoreError(kwargs["error_code"])
            return actual(path, mount, **kwargs)
        for fn, code in ((reject_dest, "DEST_NESTED_MOUNT"),
                         (reject_scratch, "SCRATCH_NESTED_MOUNT")):
            with patch.object(restore, "check_no_nested_mounts", side_effect=fn):
                self.error(code, self.stage)
        with patch.object(restore, "_copy_frame", side_effect=admission.AdmissionError("ALLOCATION_CAP")):
            self.error("ALLOCATION_CAP", self.stage)
        self.error("SCRATCH_NOT_EMPTY", self.stage)
        self.assertFalse((self.scratch / restore.RESTORE_RECEIPT_FILENAME).exists())


if __name__ == "__main__":
    unittest.main()
