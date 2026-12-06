import hashlib
import io
import json
import os
import tarfile
import tempfile
import unittest
from unittest import mock

from raw_camera_backup import source


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = os.path.join(self.temp.name, "source")
        os.makedirs(os.path.join(self.root, "2024", "02", "29"))
        self.path = "2024/02/29/My Cam_20240229010203.jpg"
        self.put(self.path, b"original")

    def put(self, path, data):
        with open(os.path.join(self.root, path), "wb") as stream:
            stream.write(data)

    def capture(self, mode, prior=None, **kwargs):
        output = io.BytesIO()
        stats = source.capture_incremental(self.root, output, "a" * 32, mode=mode,
                                           prior_index=prior, **kwargs)
        output.seek(0)
        with tarfile.open(fileobj=output, mode="r:") as tar:
            names = tar.getnames()
            expected = json.load(tar.extractfile("C12-EXPECTED.json"))
            index = json.load(tar.extractfile("C12-SOURCE-INDEX.json"))
            complete = json.load(tar.extractfile("C12-COMPLETE"))
        prior = {item["path"]: {key: item[key] for key in
                 (*source.SOURCE_IDENTITY_FIELDS, "sha256")} for item in index["files"]}
        return stats, names, expected, prior, complete

    def assert_code(self, code, fn, *args, **kwargs):
        with self.assertRaises(source.SourceError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)

    def test_full_bind_and_incremental_no_open(self):
        stats, names, expected, prior, complete = self.capture("full")
        self.assertEqual(stats["transferred_files"], 1)
        self.assertEqual(names, ["C12-EXPECTED.json", "C12-SOURCE-INDEX.json",
                                 "frames/" + self.path, "C12-COMPLETE"])
        self.assertEqual(complete["expected_sha256"], stats["expected_sha256"])
        baseline = {item["path"]: {k: item[k] for k in ("size", "mtime_ns", "sha256")}
                    for item in expected["files"]}
        bound, names, _, prior, _ = self.capture("bind", baseline)
        self.assertEqual(bound["payload_files_opened"], 1)
        self.assertEqual(bound["wire_payload_bytes_sent"], 0)
        self.assertNotIn("frames/" + self.path, names)
        original_open = os.open
        payloads = []

        def spy(path, flags, *args, **kwargs):
            if isinstance(path, str) and path.lower().endswith(".jpg"):
                payloads.append(path)
            return original_open(path, flags, *args, **kwargs)

        with mock.patch.object(source.os, "open", side_effect=spy):
            unchanged, _, _, _, _ = self.capture("incremental", prior)
        self.assertEqual(payloads, [])
        for key in ("payload_files_opened", "source_payload_bytes_read",
                    "wire_payload_bytes_sent"):
            self.assertEqual(unchanged[key], 0)
        self.assertEqual(unchanged["unchanged_reused_files"], 1)

    def test_append_replace_and_plan(self):
        _, _, _, prior, _ = self.capture("full")
        path2 = "2024/02/29/My Cam_20240229010204.jpg"
        self.put(path2, b"new")
        os.utime(os.path.join(self.root, path2), ns=(1700000000123456789, 1700000000123456789))
        plan = source.plan_capture(self.root, prior_index=prior)
        self.assertEqual((plan["added_count"], plan["reuse_count"], plan["transfer_count"]),
                         (1, 1, 1))
        stats, names, _, prior, _ = self.capture("incremental", prior)
        self.assertEqual(stats["payload_files_opened"], 1)
        self.assertIn("frames/" + path2, names)
        target = os.path.join(self.root, self.path)
        old = os.stat(target)
        self.put(self.path, b"replaced")
        os.utime(target, ns=(old.st_atime_ns, old.st_mtime_ns))
        self.assertNotEqual(os.stat(target).st_ctime_ns, old.st_ctime_ns)
        stats, names, _, _, _ = self.capture("incremental", prior)
        self.assertEqual(stats["payload_files_opened"], 1)
        self.assertIn("frames/" + self.path, names)

    def test_mutation_during_capture(self):
        self.put(self.path, b"x" * (source.CHUNK * 2))
        count = 0
        real_read = os.read

        def mutate(fd, size):
            nonlocal count
            data = real_read(fd, size)
            if size == source.CHUNK and data:
                count += 1
                if count == 1:
                    with open(os.path.join(self.root, self.path), "r+b") as stream:
                        stream.truncate(1)
            return data

        with mock.patch.object(source.os, "read", side_effect=mutate):
            self.assert_code("SOURCE_CHANGED", self.capture, "full")

    def test_bad_inventory(self):
        path = os.path.join(self.root, self.path)
        os.unlink(path)
        self.assert_code("SOURCE_EMPTY", source.plan_capture, self.root, mode="full")
        with open(os.path.join(self.root, "2024/02/29/bad.jpg"), "wb") as stream:
            stream.write(b"x")
        self.assert_code("SOURCE_INVALID_FILE", source.plan_capture, self.root, mode="full")
        os.unlink(os.path.join(self.root, "2024/02/29/bad.jpg"))
        os.symlink("/etc/passwd", path)
        self.assert_code("SOURCE_INVALID_TYPE", source.plan_capture, self.root, mode="full")

    def test_nested_mounts(self):
        path = os.path.join(self.temp.name, "mountinfo")
        with open(path, "w", encoding="utf-8") as stream:
            stream.write(f"1 2 0:1 / {self.root} rw - tmpfs tmpfs rw\n")
        source.verify_no_nested_mounts(self.root, 1, mountinfo_path=path)
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(f"2 1 0:2 / {self.root}/child rw - tmpfs tmpfs rw\n")
        self.assert_code("SOURCE_NESTED_MOUNT", source.verify_no_nested_mounts,
                         self.root, 1, mountinfo_path=path)

    def test_docker_binding(self):
        root = "/mnt/camera"
        mount = json.dumps({"Type": "bind", "Destination": "/data/timelapse", "Source": root})

        def run(args, **kwargs):
            kwargs["stdout"].write(f"true\nTIMELAPSE_DIR=/data/timelapse\n{mount}\n".encode())
            self.assertEqual(kwargs["timeout"], 10)
            self.assertEqual(kwargs["env"], {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent"})

        with mock.patch.object(source.subprocess, "run", side_effect=run):
            digest = hashlib.sha256(root.encode()).hexdigest()[:12]
            self.assertEqual(source.resolve_docker_timelapse_root(
                expected_root_sha256_prefix=digest), root)
            self.assert_code("SOURCE_BINDING_INVALID", source.resolve_docker_timelapse_root,
                             expected_root_sha256_prefix="f" * 64)
            self.assert_code("SOURCE_BINDING_INVALID", source.resolve_docker_timelapse_root,
                             expected_root_sha256_prefix=digest[:11])

    def test_long_filename_pax(self):
        name = "x" * 122 + "20240229000000.jpg"
        path = "2024/02/29/" + name
        self.put(path, b"long frame")
        output = io.BytesIO()
        source.capture_incremental(self.root, output, "a" * 32, mode="full")
        raw = output.getvalue()
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tar:
            member = tar.getmember("frames/" + path)
            self.assertEqual(member.pax_headers, {"path": "frames/" + path})
            self.assertEqual(tar.extractfile(member).read(), b"long frame")
            offset = member.offset
        self.assertEqual(raw[offset + 156:offset + 157], b"x")
        header = tarfile.TarInfo.frombuf(raw[offset:offset + 512], "utf-8", "strict")
        self.assertEqual((header.name, header.mode, header.uid, header.gid, header.mtime),
                         ("PaxHeader/frame", 0o600, 0, 0, 0))

    def test_root_and_mount_errors(self):
        for path in ("relative", self.root + "/..", None, self.root + "/missing"):
            self.assert_code("SOURCE_ROOT_INVALID", source.open_source_root, path)
        link = os.path.join(self.temp.name, "link")
        os.symlink(self.root, link)
        self.assert_code("SOURCE_ROOT_INVALID", source.open_source_root, link)
        self.assert_code("SOURCE_ROOT_INVALID", source.verify_no_nested_mounts, self.root, 1,
                         mountinfo_path=self.root + "/missing")
        bad = os.path.join(self.temp.name, "mountinfo")
        with open(bad, "w", encoding="utf-8") as stream:
            stream.write("invalid\n")
        self.assert_code("SOURCE_ROOT_INVALID", source.verify_no_nested_mounts, self.root, 1,
                         mountinfo_path=bad)

    def test_docker_bad_output(self):
        for payload in (b"x" * 16385, b"false\n", b"true\nwrong\n{}\n",
                        b"true\nTIMELAPSE_DIR=/data/timelapse\n{}\n"):
            def run(*args, **kwargs):
                kwargs["stdout"].write(payload)
            with mock.patch.object(source.subprocess, "run", side_effect=run):
                self.assert_code("SOURCE_BINDING_INVALID", source.resolve_docker_timelapse_root)
        with mock.patch.object(source.subprocess, "run", side_effect=OSError):
            self.assert_code("SOURCE_BINDING_INVALID", source.resolve_docker_timelapse_root)

    def test_scan_limits_and_drift(self):
        fd, _, mount = source.open_source_root(self.root)
        self.addCleanup(os.close, fd)
        checks = []
        files, dirs, total = source.scan_source_inventory(fd, mount, check=lambda: checks.append(1))
        self.assertTrue(checks)
        self.assertEqual(total, 8)
        self.assert_code("SOURCE_FILE_LIMIT", source.scan_source_inventory, fd, mount, max_files=0)
        self.assert_code("SOURCE_BYTE_LIMIT", source.scan_source_inventory, fd, mount, max_bytes=1)
        self.assert_code("SOURCE_INVALID_TYPE", source.scan_source_inventory, fd, mount + 1)
        self.assert_code("SOURCE_CHANGED", source._open_payload, fd, self.path, mount, {})
        with mock.patch.object(source, "fd_mount_id", return_value=mount + 1):
            self.assert_code("SOURCE_CHANGED", source._open_payload, fd, self.path, mount, dirs)
        real_listdir = os.listdir
        count = 0
        def changed(dirfd):
            nonlocal count
            result = real_listdir(dirfd)
            count += 1
            return result + (["extra"] if count == 5 else [])
        with mock.patch.object(source.os, "listdir", side_effect=changed):
            self.assert_code("SOURCE_CHANGED", source.scan_source_inventory, fd, mount)
        self.assertIn(self.path, files)

    def test_reader_writer_and_prior_errors(self):
        fd = os.open(os.path.join(self.root, self.path), os.O_RDONLY)
        self.addCleanup(os.close, fd)
        calls = []
        reader = source.HashedReader(fd, lambda: calls.append(1), 8)
        self.assertEqual(reader.read(0), b"")
        self.assertEqual(reader.read(-1), b"original")
        self.assertEqual(reader.read(1), b"")
        self.assertTrue(calls)
        os.lseek(fd, 0, os.SEEK_SET)
        self.assert_code("SOURCE_CHANGED", source.HashedReader(fd, None, 2).read, 9)
        os.lseek(fd, 0, os.SEEK_END)
        self.assert_code("SOURCE_CHANGED", source.HashedReader(fd, None, 2).read, 9)
        for value in (True, None, 0, -1, 100):
            writer = source.FullWriter(mock.Mock(write=mock.Mock(return_value=value)), None)
            self.assert_code("SOURCE_WRITE_FAILED", writer.write, b"x")
        out = io.BytesIO()
        source.FullWriter(out, lambda: calls.append(1)).write(b"x")
        source.FullWriter(out, None).flush()
        invalid = [("other", {}), ("full", {}), ("bind", None),
                   ("bind", {"bad": {}}), ("bind", {self.path: {"size": True,
                    "mtime_ns": 1, "sha256": "a" * 64}}),
                   ("bind", {self.path: {"size": 1, "mtime_ns": 1, "sha256": "bad"}})]
        for mode, prior in invalid:
            code = "SOURCE_INVALID_MODE" if mode == "other" else "SOURCE_INVALID_INDEX"
            self.assert_code(code, source._prior, mode, prior)

    def test_capture_provenance_and_binding(self):
        calls = []
        _, _, manifest, _, _ = self.capture("full", provenance={"camera": "a"},
                                            binding_check=lambda: calls.append(1))
        self.assertEqual(manifest["provenance"], {"camera": "a"})
        self.assertGreaterEqual(len(calls), 3)
        self.assert_code("SOURCE_INVALID_INDEX", source.plan_capture, self.root,
                         mode="incremental", prior_index=None)

    def test_payload_identity_and_hash_drift(self):
        fd, _, mount = source.open_source_root(self.root)
        self.addCleanup(os.close, fd)
        files, dirs, _ = source.scan_source_inventory(fd, mount)
        meta = files[self.path]
        self.assert_code("SOURCE_CHANGED", source._hash_file, fd, self.path, mount, dirs,
                         (*meta[:4], meta[4] + 1, *meta[5:]), None)
        mounts = iter([mount, mount, mount, mount, mount + 1])
        with mock.patch.object(source, "fd_mount_id", side_effect=lambda _: next(mounts)):
            self.assert_code("SOURCE_INVALID_TYPE", source._open_payload,
                             fd, self.path, mount, dirs)
        altered = dict(dirs)
        key = "2024/02/29"
        altered[key] = ((0,) * 8, dirs[key][1])
        self.assert_code("SOURCE_CHANGED", source._open_payload, fd, self.path, mount, altered)
        with mock.patch.object(source, "_hash_file", return_value="0" * 64):
            self.assert_code("SOURCE_CHANGED", self.capture, "full")

    def test_revalidate_inventory_drift(self):
        real = source.scan_source_inventory
        calls = 0
        def scan(*args, **kwargs):
            nonlocal calls
            result = real(*args, **kwargs)
            calls += 1
            if calls == 2:
                return result[0], result[1], result[2] + 1
            return result
        with mock.patch.object(source, "scan_source_inventory", side_effect=scan):
            self.assert_code("SOURCE_CHANGED", self.capture, "full")
        with open(os.path.join(self.root, "2024/02/29/sidecar.txt"), "w") as stream:
            stream.write("note")
        self.assertEqual(source.plan_capture(self.root, mode="full")["files"], 1)
        source.FullWriter(object(), None).flush()
