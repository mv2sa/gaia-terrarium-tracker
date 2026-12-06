import hashlib
import io
import os
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from raw_camera_backup import framing
from raw_camera_backup.admission import AdmissionError
from raw_camera_backup import receiver as r

PATHS = ["2024/01/02/cam-20240102030405.jpg", "2024/01/02/cam-20240102030406.jpg"]


def archive(run, files, reuse=(), mode="incremental", forge=False, corrupt=False,
            tar_format=tarfile.USTAR_FORMAT):
    expected = [{"path": path, "size": len(data), "mtime_ns": 1700000000000000000,
                 "sha256": hashlib.sha256(data).hexdigest()}
                for path, data in sorted(files.items())]
    manifest = {"version": 1, "run_id": run, "inventory_ns": 1, "files": expected}
    entries = [{**item, "ctime_ns": 1, "dev": 1, "ino": 1, "uid": 0, "mode": 0o600,
                "disposition": "reuse" if item["path"] in reuse else "transfer"}
               for item in expected]
    transferred = [item for item in entries if item["disposition"] == "transfer"]
    count = len(transferred)
    size = sum(item["size"] for item in transferred)
    stats = {"payload_files_opened": count, "source_payload_bytes_read": size,
             "wire_payload_bytes_sent": size, "unchanged_reused_files": len(reuse),
             "transferred_files": count, "total_files": len(entries) + int(forge)}
    index = {"version": 1, "run_id": run, "inventory_ns": 1, "mode": mode,
             "stats": stats, "files": entries}
    raw, index_raw = framing.canonical_json(manifest), framing.canonical_json(index)
    complete = {"version": 1, "run_id": run, "expected_sha256": hashlib.sha256(raw).hexdigest(),
                "source_index_sha256": hashlib.sha256(index_raw).hexdigest(),
                "transferred_files": count, "transferred_bytes": size + int(corrupt)}
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tar_format) as tar:
        def add(name, data):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o600
            tar.addfile(info, io.BytesIO(data))
        add("C12-EXPECTED.json", raw)
        add("C12-SOURCE-INDEX.json", index_raw)
        for item in transferred:
            add("frames/" + item["path"], files[item["path"]])
        add("C12-COMPLETE", framing.canonical_json(complete))
    return output.getvalue()


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = self.temp.name

    def tearDown(self):
        self.temp.cleanup()

    def receive(self, name, run, files, **kw):
        options = {k: kw.pop(k) for k in list(kw) if k in ("reuse", "forge", "corrupt")}
        return r.receive_incremental(io.BytesIO(archive(run, files, **options)), self.root,
                                     name, run, **kw)

    def code(self, code, fn, *args, **kwargs):
        with self.assertRaises(r.ReceiverError) as cm:
            fn(*args, **kwargs)
        self.assertEqual(cm.exception.code, code)

    def test_pax_long_frame(self):
        path = "2024/01/02/" + "c" * 122 + "20240102030405.jpg"
        raw = bytearray(archive("a" * 32, {path: b"image"}, tar_format=tarfile.PAX_FORMAT))
        offset = raw.index(b"././@PaxHeader")
        raw[offset + 100:offset + 108] = b"0000600\0"
        raw[offset + 148:offset + 156] = b"        "
        checksum = sum(raw[offset:offset + 512])
        raw[offset + 148:offset + 156] = ("%06o\0 " % checksum).encode()
        r.receive_incremental(io.BytesIO(raw), self.root, "pending", "a" * 32)
        self.assertEqual(r.verify_point(os.path.join(self.root, "pending"))["files"], 1)

    def test_shrink_reference_independent_of_base(self):
        self.receive("base", "1" * 32, {PATHS[0]: b"a", PATHS[1]: b"b"})
        base = os.path.join(self.root, "base")
        self.code("SOURCE_FILES_REMOVED", self.receive, "full", "2" * 32,
                  {PATHS[0]: b"a"}, shrink_reference_point=base)
        self.assertFalse(os.path.exists(os.path.join(self.root, "full")))
        result = self.receive("full", "2" * 32, {PATHS[0]: b"a"},
                              shrink_reference_point=base, allow_removals=True)
        self.assertEqual(result["removed_files"], 1)

    def test_full_verify_bitrot_and_extra(self):
        run = "1" * 32
        self.receive("pending", run, {PATHS[0]: b"abc"})
        point = os.path.join(self.root, "pending")
        self.assertEqual(r.verify_point(point)["files"], 1)
        path = os.path.join(point, "frames", PATHS[0])
        with open(path, "r+b") as stream:
            stream.write(b"x")
        os.utime(path, ns=(1700000000000000000, 1700000000000000000))
        self.code("INTEGRITY", r.verify_point, point)
        self.assertFalse(r.verify_point(point, check_hashes=False)["hashes_verified"])
        with open(os.path.join(point, "frames", "extra"), "wb") as stream:
            stream.write(b"x")
        self.code("INTEGRITY", r.verify_point, point, check_hashes=False)

    def test_reuse_replacement_and_removal(self):
        run = "1" * 32
        files = {PATHS[0]: b"abc", PATHS[1]: b"def"}
        self.receive("base", run, files)
        base = os.path.join(self.root, "base")
        result = self.receive("next", "2" * 32, {PATHS[0]: b"abc", PATHS[1]: b"new"},
                              reuse=[PATHS[0]], base_point=base)
        self.assertEqual(result["reused_files"], 1)
        for path, same in ((PATHS[0], True), (PATHS[1], False)):
            old = os.stat(os.path.join(base, "frames", path))
            new = os.stat(os.path.join(self.root, "next", "frames", path))
            self.assertEqual(old.st_ino == new.st_ino, same)
            if not same:
                self.assertEqual(new.st_nlink, 1)
        self.code("SOURCE_FILES_REMOVED", self.receive, "shrink", "3" * 32,
                  {PATHS[0]: b"abc"}, reuse=[PATHS[0]], base_point=base)
        self.assertFalse(os.path.exists(os.path.join(self.root, "shrink")))
        result = self.receive("shrink", "3" * 32, {PATHS[0]: b"abc"}, reuse=[PATHS[0]],
                              base_point=base, allow_removals=True)
        self.assertEqual(result["removed_files"], 1)
        self.assertTrue(os.path.exists(os.path.join(base, "frames", PATHS[1])))

    def test_forged_stats_and_completion(self):
        self.code("INTEGRITY", self.receive, "a", "1" * 32, {PATHS[0]: b"x"}, forge=True)
        self.code("INTEGRITY", self.receive, "b", "2" * 32, {PATHS[0]: b"x"}, corrupt=True)

    def test_truncation_after_reuse(self):
        self.receive("base", "1" * 32, {PATHS[0]: b"abc", PATHS[1]: b"def"})
        base = os.path.join(self.root, "base")
        raw = archive("2" * 32, {PATHS[0]: b"abc", PATHS[1]: b"z" * 100000},
                      reuse=[PATHS[0]])
        self.code("STREAM_TRUNCATED", r.receive_incremental, io.BytesIO(raw[:10000]),
                  self.root, "next", "2" * 32, base_point=base)
        self.assertEqual(r.verify_point(base)["files"], 2)

    def test_guard_and_publication(self):
        def reject(n):
            if n:
                raise AdmissionError("ALLOCATION_CAP")
        self.code("ALLOCATION_CAP", self.receive, "bad", "1" * 32, {PATHS[0]: b"x"},
                  guard=reject)
        charges = []
        run = "2" * 32
        self.receive("stage", run, {PATHS[0]: b"x"}, guard=charges.append)
        self.assertEqual(charges[-1], 0)
        point = os.path.join(self.root, "stage")
        charges.clear()
        r.verify_point(point, guard=charges.append)
        self.assertTrue(charges and not any(charges))
        result = r.publish_point(self.root, "stage", run, {"status": "ok"})
        self.assertTrue(os.path.exists(os.path.join(self.root, result["receipt_name"])))
        os.mkdir(os.path.join(self.root, "another"), 0o700)
        self.code("PUBLICATION_COLLISION", r.rename_exclusive, self.root, "another",
                  result["point_name"])

    def test_guard_leaf_private_and_publication_failures(self):
        def timeout(n):
            raise TimeoutError
        self.code("DEADLINE_EXCEEDED", r._guard, timeout, 0)
        for name in ("", ".", "..", "a/b", "a\0b", None):
            self.code("INTEGRITY", r._leaf, name)
        fd = os.open(self.root, r.DIR)
        try:
            self.code("DESTINATION_CHANGED", r._private_dir, fd, (1, 2, 3))
            os.chmod(self.root, 0o755)
            self.code("DESTINATION_CHANGED", r._private_dir, fd)
            os.chmod(self.root, 0o700)
            with patch.object(r.os, "write", return_value=0):
                self.code("WRITE_FAILED", r._write_all, fd, b"x")
        finally:
            os.close(fd)
        path = os.path.join(self.root, "old")
        with open(path, "wb") as stream:
            stream.write(b"x")
        os.chmod(path, 0o644)
        self.code("PUBLICATION_FAILED", r.rename_exclusive, self.root, "old", "new")
        os.chmod(path, 0o600)
        self.code("PUBLICATION_FAILED", r.rename_exclusive, self.root, "old", "new",
                  expected_obj_key=())
        with patch.object(r.ctypes, "CDLL", return_value=object()):
            self.code("PUBLICATION_FAILED", r.rename_exclusive, self.root, "old", "new")
        self.code("INVALID_RUN_ID", r.publish_point, self.root, "x", "bad", {})

    def test_tar_rejects_bad_headers_padding_and_trailers(self):
        def header():
            info = tarfile.TarInfo("x")
            info.mode = 0o600
            info.size = 1
            return bytearray(info.tobuf(format=tarfile.USTAR_FORMAT))
        def checksum(data):
            data[148:156] = b"        "
            data[148:156] = ("%06o\0 " % sum(data)).encode()
        for offset, value in ((0, ord("y")), (100, ord("7")), (108, ord("1")),
                              (257, ord("x")), (265, ord("a")), (156, ord("2"))):
            data = header()
            data[offset] = value
            checksum(data)
            self.code("INTEGRITY", r._Tar(io.BytesIO(data), None).header, "x")
        data = header()
        data[0] ^= 1
        self.code("INTEGRITY", r._Tar(io.BytesIO(data), None).header, "x")
        self.code("INTEGRITY", r._Tar(io.BytesIO(b"x" + b"z" * 511), None).content, 1)
        self.code("INTEGRITY", r._Tar(io.BytesIO(bytes(1024) + b"x"), None).finish)
        self.code("STREAM_TRUNCATED", r._Tar(io.BytesIO(), None).read, 1)
        self.code("STREAM_TRUNCATED", r._Tar(io.StringIO("x"), None).read, 1)
        self.code("INTEGRITY", r._Tar(io.BytesIO(header()), None).metadata, "x", 0)
        self.code("INTEGRITY", r._Tar.number, b"nonsense")

    def test_manifest_index_and_private_errors(self):
        manifest = {"version": 1, "run_id": "1" * 32, "inventory_ns": 1,
                    "files": [{"path": PATHS[0], "size": 1, "mtime_ns": 1,
                               "sha256": "a" * 64}]}
        for field, value in (("version", 2), ("run_id", "bad"), ("files", []),
                             ("inventory_ns", True)):
            bad = dict(manifest, **{field: value})
            self.code("INTEGRITY", r._manifest, bad)
        for item in (dict(manifest["files"][0], path="bad"),
                     dict(manifest["files"][0], size=-1),
                     dict(manifest["files"][0], sha256="z")):
            self.code("INTEGRITY", r._manifest, dict(manifest, files=[item]))
        self.code("INTEGRITY", r._manifest, manifest, max_bytes=0)
        self.code("INTEGRITY", r._manifest, dict(manifest, files=manifest["files"] * 2))
        for index in (None, {}, {"version": 2}, {"version": 1, "run_id": "1" * 32,
                      "mode": "bad", "inventory_ns": 1, "stats": {}, "files": []}):
            self.code("INTEGRITY", r._index, index, manifest)
        parent = os.open(self.root, r.DIR)
        try:
            with open(os.path.join(self.root, "file"), "wb") as stream:
                stream.write(b"abc")
            os.chmod(os.path.join(self.root, "file"), 0o644)
            self.code("INTEGRITY", r._read_private, parent, "file", None)
            os.chmod(os.path.join(self.root, "file"), 0o600)
            with patch.object(r.framing, "DEFAULT_MAX_METADATA_JSON", 1):
                self.code("INTEGRITY", r._read_private, parent, "file", None)
            os.mkdir(os.path.join(self.root, "dir"), 0o700)
            with patch.object(r, "fd_mount_id", return_value=99):
                self.code("DESTINATION_CHANGED", r._subdir, parent, "dir", 1)
        finally:
            os.close(parent)

    def test_receive_rejections(self):
        self.code("INVALID_RUN_ID", r.receive_incremental, io.BytesIO(), self.root, "x", "bad")
        self.code("INTEGRITY", r.receive_incremental, io.BytesIO(), self.root, "x", "1" * 32,
                  max_files=True)
        raw = archive("1" * 32, {PATHS[0]: b"a"}, reuse=[PATHS[0]])
        self.code("BASE_POINT_REQUIRED", r.receive_incremental, io.BytesIO(raw), self.root,
                  "x", "1" * 32)
        os.mkdir(os.path.join(self.root, "occupied"), 0o700)
        self.code("PUBLICATION_COLLISION", self.receive, "occupied", "2" * 32, {PATHS[0]: b"a"})

    def test_index_and_stream_additional_errors(self):
        run = "1" * 32
        raw = archive(run, {PATHS[0]: b"a"})
        tar = r._Tar(io.BytesIO(raw), None)
        manifest = r._json(tar.metadata("C12-EXPECTED.json", 100000))
        index = r._json(tar.metadata("C12-SOURCE-INDEX.json", 100000))
        bad = dict(index, stats={})
        self.code("INTEGRITY", r._index, bad, manifest)
        bad = dict(index, files=[dict(index["files"][0], disposition="bad")])
        self.code("INTEGRITY", r._index, bad, manifest)
        self.code("INTEGRITY", r._json, b"{")
        self.code("STREAM_TRUNCATED", r._Tar(io.BytesIO(), None).finish)
        self.code("STREAM_TRUNCATED", r._Tar(io.StringIO("x" * 1025), None).finish)
        for kind in ("size", "hash"):
            real_header = r._Tar.header
            real_content = r._Tar.content
            def modified_header(obj, name):
                size = real_header(obj, name)
                return size + 1 if kind == "size" and name.startswith("frames/") else size
            def modified_content(obj, size, sink=None):
                result = real_content(obj, size, sink)
                return "0" * 64 if sink is not None else result
            with patch.object(r._Tar, "header", modified_header):
                with patch.object(r._Tar, "content", modified_content if kind == "hash"
                                  else real_content):
                    self.code("INTEGRITY", r.receive_incremental, io.BytesIO(raw), self.root,
                              "stage-" + kind, run)

    def test_scrub_structure_and_mount_failures(self):
        self.receive("point", "1" * 32, {PATHS[0]: b"abc"})
        point = os.path.join(self.root, "point")
        extra = os.path.join(point, "frames", "extra")
        os.mkdir(extra, 0o700)
        self.code("INTEGRITY", r.verify_point, point)
        os.rmdir(extra)
        file = os.path.join(point, "frames", PATHS[0])
        os.chmod(file, 0o644)
        self.code("INTEGRITY", r.verify_point, point)
        os.chmod(file, 0o600)
        os.unlink(file)
        self.code("INTEGRITY", r.verify_point, point)

    def test_write_json_short_read_and_publication_mismatch(self):
        parent = os.open(self.root, r.DIR)
        try:
            with patch.object(r.os, "read", return_value=b""):
                self.code("INTEGRITY", r._write_json_fd, parent, "short", b"abc", None)
        finally:
            os.close(parent)

    def test_additional_error_boundaries(self):
        self.code("INTEGRITY", r._Tar(io.BytesIO(b"x" + bytes(1023)), None).finish)
        class BadTrailer:
            def __init__(self):
                self.calls = 0
            def read(self, size):
                self.calls += 1
                return bytes(1024) if self.calls == 1 else "not bytes"
        self.code("INTEGRITY", r._Tar(BadTrailer(), None).finish)
        fd = os.open(self.root, r.DIR)
        try:
            with self.assertRaises(OSError):
                r._dirs(fd, "missing/leaf")
            path = os.path.join(self.root, "metadata")
            with open(path, "wb") as stream:
                stream.write(b"x")
            os.chmod(path, 0o600)
            with patch.object(r.os, "read", side_effect=[b"x" * 10, b""]), \
                    patch.object(r.framing, "DEFAULT_MAX_METADATA_JSON", 5):
                self.code("INTEGRITY", r._read_private, fd, "metadata", None)
        finally:
            os.close(fd)
        self.receive("base", "1" * 32, {PATHS[0]: b"abc"})
        base = os.path.join(self.root, "base")
        real = r.fd_mount_id
        calls = 0
        def changed_mount(fd):
            nonlocal calls
            calls += 1
            return real(fd) if calls == 1 else -1
        with patch.object(r, "fd_mount_id", changed_mount):
            self.code("DESTINATION_CHANGED", self.receive, "next", "2" * 32,
                      {PATHS[0]: b"abc"}, reuse=[PATHS[0]], base_point=base)
