import errno
import hashlib
import io
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from raw_camera_backup import admission as a


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = self.temp.name

    def tearDown(self):
        self.temp.cleanup()

    def guard(self, **kwargs):
        return a.DestinationGuard(self.root, min_free_bytes=0, min_free_inodes=0, **kwargs)

    def assert_code(self, code, fn, *args):
        with self.assertRaises(a.AdmissionError) as cm:
            fn(*args)
        self.assertEqual(cm.exception.code, code)

    def test_path_and_modes(self):
        self.assert_code("INVALID_DESTINATION", a.DestinationGuard, "relative")
        os.symlink(self.root, self.root + "-link")
        try:
            self.assert_code("INVALID_DESTINATION", a.DestinationGuard, self.root + "-link")
        finally:
            os.unlink(self.root + "-link")
        os.chmod(self.root, 0o755)
        self.assert_code("UNSAFE_DESTINATION", self.guard().open)
        os.chmod(self.root, 0o700)
        with self.assertRaises(ValueError):
            self.guard(max_allocated_bytes=True)

    def test_lock_and_close(self):
        with self.guard() as guard:
            lock, root = guard._lock_fd, guard._dest_fd
            self.assert_code("DESTINATION_BUSY", self.guard().open)
            guard.revalidate()
        guard.close()
        for fd in (lock, root):
            with self.assertRaises(OSError) as cm:
                os.fstat(fd)
            self.assertEqual(cm.exception.errno, errno.EBADF)

    def test_scan_deduplicates_and_rejects_symlinks(self):
        with self.guard() as guard:
            os.mkdir(os.path.join(self.root, "pending-a"))
            path = os.path.join(self.root, "pending-a", "file")
            with open(path, "wb") as stream:
                stream.write(b"x" * 8192)
            os.link(path, os.path.join(self.root, "shared"))
            stats = guard.scan_usage()
            expected = sum(os.stat(p).st_blocks * 512 for p in (
                path, os.path.join(self.root, "pending-a"),
                os.path.join(self.root, a.LOCK_FILENAME)))
            self.assertEqual(stats["observed_bytes"], expected)
            self.assertEqual(stats["unique_inodes"], 3)
            self.assertEqual(stats["pending_dirs"], ["pending-a"])
            os.symlink(path, os.path.join(self.root, "bad"))
            self.assert_code("UNSAFE_ENTRY", guard.scan_usage)

    def test_space_and_charge(self):
        with self.guard(max_allocated_bytes=8191) as guard:
            st = SimpleNamespace(f_bavail=10, f_frsize=4096, f_favail=3)
            with patch.object(a.os, "fstatvfs", return_value=st):
                guard.min_free_bytes = 40960
                guard.min_free_inodes = 3
                guard.check_space()
                self.assert_code("INSUFFICIENT_SPACE", guard.check_space, 1)
                guard.min_free_bytes = 0
                guard.min_free_inodes = 4
                self.assert_code("INSUFFICIENT_INODES", guard.check_space)
                guard.min_free_inodes = 0
                self.assert_code("ALLOCATION_CAP", guard.charge, 1)
                with self.assertRaises(ValueError):
                    guard.charge(True)
                guard.max_allocated_bytes = 8192
                guard.charge(1)
                self.assertEqual(guard.stats["peak_upper_bytes"], 8192)

    def test_mount_helpers(self):
        self.assertEqual(a.unescape_mountinfo(r"/a\040b\134c"), "/a b\\c")
        self.assertIsNone(a.parse_mountinfo_line("bad"))
        entry = a.parse_mountinfo_line(r"7 1 8:1 / /a\040b rw - ext4 /dev/a rw")
        self.assertEqual(entry["mount_point"], "/a b")
        self.assert_code("MOUNT_ID_UNAVAILABLE", a.fd_mount_id, -1)
        with self.guard() as guard:
            info = a.find_mount_for_fd(guard._dest_fd)
            witness = {k: info[k] for k in a._WITNESS_KEYS}
            self.assertEqual(a.verify_mount_witness(guard._dest_fd, witness), info)
            witness["source"] += "x"
            self.assert_code("MOUNT_WITNESS_MISMATCH", a.verify_mount_witness,
                             guard._dest_fd, witness)
            with self.assertRaises(a.AdmissionError) as cm:
                a.find_mount_for_fd(guard._dest_fd, mountinfo_path="/no/such/file")
            self.assertEqual(cm.exception.code, "MOUNT_WITNESS_UNAVAILABLE")

    def test_quota(self):
        with self.guard(check_quota=True) as guard:
            guard.mount_info = {"source": "/dev/test"}
            guard._quotactl = lambda *args: (-1, errno.ESRCH)
            guard.check_quota()
            guard._quotactl = lambda *args: (0, 0)
            self.assert_code("QUOTA_ACTIVE", guard.check_quota)
            guard._quotactl = lambda *args: (-1, errno.EACCES)
            self.assert_code("QUOTA_UNKNOWN", guard.check_quota)
            guard.allow_unknown_quota = True
            guard.check_quota()

    def test_discovery(self):
        with self.guard() as guard:
            for index, status in enumerate(("VERIFIED_AS_FOUND", "VERIFIED_INCREMENTAL_POINT",
                                            "VERIFIED_RAW_CAMERA_POINT")):
                run_id = f"{index:032x}"
                point = os.path.join(self.root, "point-" + run_id)
                os.mkdir(point, 0o700)
                data = json.dumps({"run_id": run_id}).encode()
                expected = os.path.join(point, "expected.json")
                with open(expected, "wb") as stream:
                    stream.write(data)
                os.chmod(expected, 0o600)
                receipt = {"run_id": run_id, "status": status, "inventory_ns": index,
                           "files": 1, "bytes": 1, "published_ns": index + 1,
                           "manifest_sha256": hashlib.sha256(data).hexdigest()}
                if index:
                    index_data = json.dumps({"version": 1, "run_id": run_id}).encode()
                    index_path = os.path.join(point, "source-index.json")
                    with open(index_path, "wb") as stream:
                        stream.write(index_data)
                    os.chmod(index_path, 0o600)
                    receipt["source_index_sha256"] = hashlib.sha256(index_data).hexdigest()
                path = os.path.join(self.root, "receipt-" + run_id + ".json")
                with open(path, "w", encoding="utf-8") as stream:
                    json.dump(receipt, stream)
                os.chmod(path, 0o600)
                if index == 2:
                    with open(expected, "wb") as stream:
                        stream.write(b"tampered")
            points = guard.discover_verified_points()
            self.assertEqual([p["status"] for p in points],
                             ["VERIFIED_AS_FOUND", "VERIFIED_INCREMENTAL_POINT"])
            self.assertEqual(guard.latest_verified_point(), points[-1])
            self.assertEqual(len(guard.inspect_points()["corrupt"]), 1)

    def test_prospective_space(self):
        with self.guard() as guard:
            st = SimpleNamespace(f_bavail=10, f_frsize=4096, f_favail=1)
            with patch.object(a.os, "fstatvfs", return_value=st):
                with patch.object(guard, "check_space", wraps=guard.check_space) as check:
                    guard.charge(1)
                    check.assert_called_once_with(8192, additional_inodes=1)
                guard.min_free_inodes = 1
                self.assert_code("INSUFFICIENT_INODES", guard.charge, 1)
                guard.min_free_inodes = 0
                guard.min_free_bytes = 40960 - 8191
                self.assert_code("INSUFFICIENT_SPACE", guard.charge, 1)

    def test_mount_relative_path(self):
        mount = {"root": "/vol/cam", "mount_point": self.root, "major_minor": "8:1"}
        nested = os.path.join(self.root, "2024")
        os.mkdir(nested)
        with patch.object(a, "find_mount_for_fd", return_value=mount) as find:
            self.assertEqual(a.mount_relative_path(nested), ("8:1", "/vol/cam/2024"))
            fd = find.call_args.args[0]
            with self.assertRaises(OSError):
                os.fstat(fd)

    def test_revalidate_drift_and_deadline(self):
        with self.guard() as guard:
            os.chmod(self.root, 0o755)
            self.assert_code("DESTINATION_CHANGED", guard.revalidate)
            os.chmod(self.root, 0o700)
            guard.deadline = 0
            self.assert_code("DEADLINE_EXCEEDED", guard.charge)

    def test_invalid_mount_and_arguments(self):
        for token in (r"\x00", r"\400", "\\"):
            with self.assertRaises(ValueError):
                a.unescape_mountinfo(token)
        for line in ("1 2 3:4 / / - x y z", "x 2 3:4 / / rw - x y z",
                     "1 x 3:4 / / rw - x y z", "1 2 bad / / rw - x y z"):
            self.assertIsNone(a.parse_mountinfo_line(line))
        for options in ({"min_free_bytes": None}, {"min_free_inodes": None},
                        {"min_free_bytes": True}, {"min_free_inodes": -1},
                        {"deadline": True}, {"deadline": float("inf")}, {"deadline": "x"}):
            with self.assertRaises(ValueError):
                a.DestinationGuard(self.root, **options)
        with self.guard(lock=False) as guard:
            self.assertIsNone(guard._lock_fd)
            self.assert_code("DESTINATION_BUSY", guard.open)
            for witness in (None, {}, {"mount_point": ""}):
                self.assert_code("MOUNT_WITNESS_MISMATCH", a.verify_mount_witness,
                                 guard._dest_fd, witness)
            with patch.object(a, "fd_mount_id", return_value=999999):
                self.assert_code("MOUNT_WITNESS_UNAVAILABLE", a.find_mount_for_fd, guard._dest_fd)
            for value in (-1, True, "x"):
                with self.assertRaises(ValueError):
                    guard.check_space(value)
            guard.check_quota()

    def test_witness_lock_and_quota_unknown(self):
        with self.guard(lock=False) as guard:
            info = a.find_mount_for_fd(guard._dest_fd)
            witness = {key: info[key] for key in a._WITNESS_KEYS}
        with self.guard(lock=False, mount_witness=witness) as guard:
            guard.revalidate()
            witness["source"] += "x"
            self.assert_code("DESTINATION_CHANGED", guard.revalidate)
        self.assert_code("MOUNT_WITNESS_MISMATCH",
                         self.guard(lock=False, mount_witness=witness).open)
        lock = os.path.join(self.root, a.LOCK_FILENAME)
        with open(lock, "wb"):
            pass
        os.chmod(lock, 0o644)
        self.assert_code("UNSAFE_LOCK", self.guard().open)
        os.unlink(lock)
        with self.guard(check_quota=True) as guard:
            guard.mount_info = {"source": "overlay"}
            self.assert_code("QUOTA_UNKNOWN", guard.check_quota)
            guard.allow_unknown_quota = True
            guard.check_quota()

    def test_bad_receipts_and_scan_drift(self):
        with self.guard() as guard:
            for i, raw in enumerate((b"{}", b"[]", b"{", b'{"inventory_ns":true}')):
                run = f"{i:032x}"
                os.mkdir(os.path.join(self.root, "point-" + run), 0o700)
                name = os.path.join(self.root, "receipt-" + run + ".json")
                with open(name, "wb") as stream:
                    stream.write(raw)
                os.chmod(name, 0o600)
            self.assertEqual(guard.discover_verified_points(), [])
            self.assertIsNone(guard.latest_verified_point())
            orig = a.os.fstat
            def changed(fd):
                st = orig(fd)
                if fd not in (guard._dest_fd, guard._lock_fd):
                    return SimpleNamespace(st_dev=st.st_dev, st_ino=st.st_ino + 1,
                                           st_mode=st.st_mode, st_uid=st.st_uid)
                return st
            with patch.object(a.os, "fstat", side_effect=changed):
                self.assert_code("UNSAFE_ENTRY", guard.scan_usage)

    def test_additional_branch_boundaries(self):
        with patch("builtins.open", return_value=io.StringIO("pos:\t0\n")):
            self.assert_code("MOUNT_ID_UNAVAILABLE", a.fd_mount_id, 1)
        with self.guard() as guard:
            with patch.object(a, "fd_mount_id", return_value=-1):
                self.assert_code("DESTINATION_CHANGED", guard.revalidate)
            guard.charge(1)
            guard.charge(0)
            run = "a" * 32
            point = os.path.join(self.root, "point-" + run)
            os.mkdir(point, 0o700)
            expected = os.path.join(point, "expected.json")
            with open(expected, "wb") as stream:
                stream.write(b"x")
            os.chmod(expected, 0o600)
            path = os.path.join(self.root, "receipt-" + run + ".json")
            receipt = {"run_id": run, "status": "VERIFIED_AS_FOUND",
                       "manifest_sha256": hashlib.sha256(b"x").hexdigest(),
                       "inventory_ns": True}
            with open(path, "w", encoding="utf-8") as stream:
                json.dump(receipt, stream)
            os.chmod(path, 0o600)
            self.assertEqual(guard.discover_verified_points(), [])
            os.chmod(expected, 0o644)
            fd = os.open(point, a._DIR_FLAGS)
            try:
                with self.assertRaises(ValueError):
                    a.DestinationGuard._read_private(fd, "expected.json")
                os.chmod(expected, 0o600)
                with patch.object(a.os, "read", side_effect=[b"xxxx", b""]):
                    with self.assertRaises(ValueError):
                        a.DestinationGuard._read_private(fd, "expected.json", 2)
            finally:
                os.close(fd)
            os.chmod(point, 0o755)
            self.assertEqual(guard.discover_verified_points(), [])
