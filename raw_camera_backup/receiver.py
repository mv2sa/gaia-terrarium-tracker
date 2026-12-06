"""Strict streaming receiver and read-only verifier for camera backup points."""
import ctypes
import errno
import hashlib
import os
import re
import stat
from . import camera_contract, framing
from .admission import AdmissionError, fd_mount_id
CHUNK = 65536
DEFAULT_MAX_FILES = 100000
DEFAULT_MAX_BYTES = 100 * 2**30
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
CREATE = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
class ReceiverError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)
def _guard(guard, n):
    try:
        if guard is not None:
            guard(n)
    except AdmissionError as exc:
        raise ReceiverError(exc.code) from exc
    except TimeoutError as exc:
        raise ReceiverError("DEADLINE_EXCEEDED") from exc
def object_key(st):
    return (st.st_dev, st.st_ino, st.st_uid, st.st_mode, st.st_nlink, st.st_size,
            st.st_mtime_ns, st.st_ctime_ns)
def _leaf(name):
    if not isinstance(name, str) or name in ("", ".", "..") or "/" in name or "\0" in name:
        raise ReceiverError("INTEGRITY")
    return name
def _private_dir(fd, expected=None):
    st = os.fstat(fd)
    if (st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700
            or (expected is not None and expected not in (object_key(st),
                (st.st_dev, st.st_ino, st.st_uid, st.st_mode)))):
        raise ReceiverError("DESTINATION_CHANGED")
    return st
def rename_exclusive(parent_dir, old_name, new_name, *, expected_parent_key=None,
                     expected_obj_key=None):
    _leaf(old_name)
    _leaf(new_name)
    fd = os.open(parent_dir, DIR)
    try:
        _private_dir(fd, expected_parent_key)
        old = os.stat(old_name, dir_fd=fd, follow_symlinks=False)
        if (old.st_uid != os.geteuid() or old.st_mode & 0o077
                or (expected_obj_key is not None and object_key(old) != expected_obj_key)):
            raise ReceiverError("PUBLICATION_FAILED")
        libc = ctypes.CDLL(None, use_errno=True)
        try:
            fn = libc.renameat2
            fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            fn.restype = ctypes.c_int
            rc = fn(fd, os.fsencode(old_name), fd, os.fsencode(new_name), 1)
        except AttributeError as exc:
            raise ReceiverError("PUBLICATION_FAILED") from exc
        if rc:
            raise ReceiverError("PUBLICATION_COLLISION" if ctypes.get_errno() == errno.EEXIST
                                else "PUBLICATION_FAILED")
        os.fsync(fd)
        new = os.stat(new_name, dir_fd=fd, follow_symlinks=False)
        if object_key(new)[:-1] != object_key(old)[:-1]:
            raise ReceiverError("PUBLICATION_FAILED")
    finally:
        os.close(fd)
def _write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise ReceiverError("WRITE_FAILED")
        view = view[written:]
def _write_json_fd(parent, filename, data, guard):
    _guard(guard, len(data) + 4096)
    fd = os.open(_leaf(filename), CREATE, 0o600, dir_fd=parent)
    try:
        _write_all(fd, data)
        os.fsync(fd)
        os.lseek(fd, 0, os.SEEK_SET)
        actual = bytearray()
        while len(actual) < len(data):
            chunk = os.read(fd, min(CHUNK, len(data) - len(actual)))
            if not chunk:
                break
            actual.extend(chunk)
        if actual != data or os.read(fd, 1):
            raise ReceiverError("INTEGRITY")
        return object_key(os.fstat(fd))
    finally:
        os.close(fd)
def write_private_json(parent_dir, filename, obj, *, guard=None, expected_parent_key=None):
    data = framing.canonical_json(obj)
    parent = os.open(parent_dir, DIR)
    try:
        _private_dir(parent, expected_parent_key)
        key = _write_json_fd(parent, filename, data, guard)
        os.fsync(parent)
        return key, hashlib.sha256(data).hexdigest()
    finally:
        os.close(parent)
class _Tar:
    def __init__(self, stream, guard):
        self.stream, self.guard = stream, guard
    def read(self, size):
        chunks = []
        while size:
            _guard(self.guard, 0)
            data = self.stream.read(min(size, CHUNK))
            if not isinstance(data, bytes) or not data or len(data) > size:
                raise ReceiverError("STREAM_TRUNCATED")
            chunks.append(data)
            size -= len(data)
        return b"".join(chunks)
    @staticmethod
    def number(field):
        text = field.strip(b" \0")
        if not text or any(c not in b"01234567" for c in text):
            raise ReceiverError("INTEGRITY")
        return int(text, 8)
    def header(self, name):
        h = self.read(512)
        try:
            def validate(header):
                checksum = self.number(header[148:156])
                if (sum(header[:148]) + 8 * 32 + sum(header[156:]) != checksum
                        or header[257:265] != b"ustar\0" + b"00"
                        or self.number(header[100:108]) != 0o600
                        or self.number(header[108:116]) != 0
                        or self.number(header[116:124]) != 0 or header[265:297].strip(b"\0")
                        or header[297:329].strip(b"\0") or header[157:257].strip(b"\0")):
                    raise ReceiverError("INTEGRITY")
            validate(h)
            if h[156:157] == b"x":
                size = self.number(h[124:136])
                if size > 512:
                    raise ReceiverError("INTEGRITY")
                payload = self.content(size)
                if payload != (str(size) + " path=" + name + "\n").encode("utf-8"):
                    raise ReceiverError("INTEGRITY")
                h = self.read(512)
                validate(h)
                if h[156:157] not in (b"0", b"\0"):
                    raise ReceiverError("INTEGRITY")
                return self.number(h[124:136])
            if h[156:157] not in (b"0", b"\0"):
                raise ReceiverError("INTEGRITY")
            part = h[:100].split(b"\0", 1)[0]
            prefix = h[345:500].split(b"\0", 1)[0]
            actual = (prefix + b"/" if prefix else b"") + part
            if actual != name.encode("utf-8"):
                raise ReceiverError("INTEGRITY")
            return self.number(h[124:136])
        except (ValueError, UnicodeError):
            raise ReceiverError("INTEGRITY") from None
    def content(self, size, sink=None):
        digest = hashlib.sha256()
        result = []
        left = size
        while left:
            data = self.read(min(left, CHUNK))
            digest.update(data)
            if sink is None:
                result.append(data)
            else:
                _write_all(sink, data)
            left -= len(data)
        padding = (-size) % 512
        if padding and self.read(padding) != bytes(padding):
            raise ReceiverError("INTEGRITY")
        return b"".join(result) if sink is None else digest.hexdigest()
    def metadata(self, name, limit):
        size = self.header(name)
        if size > limit:
            raise ReceiverError("INTEGRITY")
        return self.content(size)
    def finish(self):
        if self.read(1024) != bytes(1024):
            raise ReceiverError("INTEGRITY")
        while True:
            _guard(self.guard, 0)
            data = self.stream.read(CHUNK)
            if not isinstance(data, bytes):
                raise ReceiverError("INTEGRITY")
            if not data:
                break
            if any(data):
                raise ReceiverError("INTEGRITY")
def _json(data):
    try:
        return framing.parse_strict_json(data)
    except framing.FramingError as exc:
        raise ReceiverError("INTEGRITY") from exc
def _int(value):
    return type(value) is int and value >= 0
def _manifest(obj, run_id=None, max_files=DEFAULT_MAX_FILES, max_bytes=DEFAULT_MAX_BYTES):
    if (not isinstance(obj, dict) or not {"version", "run_id", "inventory_ns", "files"}
            <= obj.keys() or obj.keys() - {"version", "run_id", "inventory_ns", "files",
                                           "provenance"}
            or type(obj["version"]) is not int or obj["version"] != 1
            or not isinstance(obj["run_id"], str)
            or not re.fullmatch(r"[0-9a-f]{32}", obj["run_id"])
            or (run_id is not None and obj["run_id"] != run_id)
            or not _int(obj["inventory_ns"]) or not isinstance(obj["files"], list)
            or not 1 <= len(obj["files"]) <= max_files):
        raise ReceiverError("INTEGRITY")
    last, total = "", 0
    for item in obj["files"]:
        if (not isinstance(item, dict) or set(item) != {"path", "size", "mtime_ns", "sha256"}
                or not isinstance(item["path"], str) or item["path"] <= last
                or not _int(item["size"]) or not _int(item["mtime_ns"])
                or not isinstance(item["sha256"], str) or not SHA256_RE.fullmatch(item["sha256"])):
            raise ReceiverError("INTEGRITY")
        try:
            camera_contract.validate_relative_frame_path(item["path"])
        except camera_contract.ContractError as exc:
            raise ReceiverError("INTEGRITY") from exc
        last = item["path"]
        total += item["size"]
    if total > max_bytes:
        raise ReceiverError("INTEGRITY")
    return {item["path"]: item for item in obj["files"]}
def _index(index, manifest):
    if (not isinstance(index, dict) or set(index) !=
            {"version", "run_id", "mode", "inventory_ns", "stats", "files"}
            or type(index["version"]) is not int or index["version"] != 1
            or index["run_id"] != manifest["run_id"]
            or index["inventory_ns"] != manifest["inventory_ns"]
            or type(index["inventory_ns"]) is not int
            or index["mode"] not in ("full", "bind", "incremental")
            or not isinstance(index["files"], list)
            or len(index["files"]) != len(manifest["files"])):
        raise ReceiverError("INTEGRITY")
    stats = index["stats"]
    keys = {"payload_files_opened", "source_payload_bytes_read", "wire_payload_bytes_sent",
            "unchanged_reused_files", "transferred_files", "total_files"}
    if not isinstance(stats, dict) or set(stats) != keys or not all(map(_int, stats.values())):
        raise ReceiverError("INTEGRITY")
    transfer, count = 0, 0
    for item, expected in zip(index["files"], manifest["files"]):
        if (not isinstance(item, dict) or set(item) !=
                {"path", "size", "mtime_ns", "ctime_ns", "dev", "ino", "uid", "mode",
                 "sha256", "disposition"} or any(item[k] != expected[k] for k in expected)
                or not all(_int(item[k]) for k in ("size", "mtime_ns", "ctime_ns", "dev",
                                                   "ino", "uid", "mode"))
                or item["disposition"] not in ("reuse", "transfer")):
            raise ReceiverError("INTEGRITY")
        if item["disposition"] == "transfer":
            count += 1
            transfer += item["size"]
    if (stats["total_files"] != len(index["files"]) or stats["transferred_files"] != count
            or stats["unchanged_reused_files"] != len(index["files"]) - count
            or stats["wire_payload_bytes_sent"] != transfer
            or (index["mode"] == "incremental" and
                (stats["payload_files_opened"] < count or
                 (count == 0 and (stats["payload_files_opened"] or
                                  stats["source_payload_bytes_read"])) ))):
        raise ReceiverError("INTEGRITY")
    return count, transfer
def _read_private(parent, name, guard):
    fd = os.open(name, READ, dir_fd=parent)
    try:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                or st.st_size > framing.DEFAULT_MAX_METADATA_JSON):
            raise ReceiverError("INTEGRITY")
        chunks, total = [], 0
        while True:
            _guard(guard, 0)
            data = os.read(fd, CHUNK)
            if not data:
                return b"".join(chunks)
            total += len(data)
            if total > framing.DEFAULT_MAX_METADATA_JSON:
                raise ReceiverError("INTEGRITY")
            chunks.append(data)
    finally:
        os.close(fd)
def _subdir(parent, name, mount=None):
    fd = os.open(name, DIR, dir_fd=parent)
    try:
        _private_dir(fd)
        if mount is not None and fd_mount_id(fd) != mount:
            raise ReceiverError("DESTINATION_CHANGED")
        return fd
    except BaseException:
        os.close(fd)
        raise
def _dirs(root, path, *, create=False, guard=None, dirty=None, mount=None):
    fd = os.dup(root)
    prefix = ""
    try:
        for part in path.split("/")[:-1]:
            prefix = prefix + "/" + part if prefix else part
            if create:
                try:
                    os.stat(part, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    _guard(guard, 4096)
                    os.mkdir(part, 0o700, dir_fd=fd)
            child = _subdir(fd, part, mount)
            os.close(fd)
            fd = child
            if dirty is not None:
                dirty.add(prefix)
        return fd
    except BaseException:
        os.close(fd)
        raise
def _file_stat(fd, item):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
            or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size != item["size"]
            or st.st_mtime_ns != item["mtime_ns"]):
        raise ReceiverError("INTEGRITY")
    return st
def _verify_frames(frames, manifest, guard, hashes, mount):
    expected = {item["path"]: item for item in manifest["files"]}
    dirs = {"/".join(path.split("/")[:depth]) for path in expected for depth in (1, 2, 3)}
    found = set()
    def walk(fd, prefix=""):
        for name in os.listdir(fd):
            _guard(guard, 0)
            path = f"{prefix}/{name}" if prefix else name
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                child = _subdir(fd, name, mount)
                try:
                    if path not in dirs:
                        raise ReceiverError("INTEGRITY")
                    walk(child, path)
                finally:
                    os.close(child)
            elif path in expected:
                child = os.open(name, READ, dir_fd=fd)
                try:
                    before = _file_stat(child, expected[path])
                    if fd_mount_id(child) != mount:
                        raise ReceiverError("DESTINATION_CHANGED")
                    if hashes is True or (isinstance(hashes, set) and path in hashes):
                        digest = hashlib.sha256()
                        while True:
                            _guard(guard, 0)
                            data = os.read(child, CHUNK)
                            if not data:
                                break
                            digest.update(data)
                        if digest.hexdigest() != expected[path]["sha256"]:
                            raise ReceiverError("INTEGRITY")
                    if object_key(before) != object_key(os.fstat(child)):
                        raise ReceiverError("INTEGRITY")
                    found.add(path)
                finally:
                    os.close(child)
            else:
                raise ReceiverError("INTEGRITY")
    walk(frames)
    if found != set(expected):
        raise ReceiverError("INTEGRITY")
def verify_point(point_dir, *, guard=None, check_hashes=True):
    point = os.open(point_dir, DIR)
    try:
        _private_dir(point)
        mount = fd_mount_id(point)
        raw = _read_private(point, "expected.json", guard)
        manifest = _json(raw)
        _manifest(manifest)
        frames = _subdir(point, "frames", mount)
        try:
            _verify_frames(frames, manifest, guard, bool(check_hashes), mount)
        finally:
            os.close(frames)
        return {"run_id": manifest["run_id"], "files": len(manifest["files"]),
                "bytes": sum(item["size"] for item in manifest["files"]),
                "manifest_sha256": hashlib.sha256(raw).hexdigest(),
                "hashes_verified": bool(check_hashes)}
    finally:
        os.close(point)
def receive_incremental(stream, dest_root, staging_name, run_id, *, base_point=None,
                        shrink_reference_point=None,
                        allow_removals=False, guard=None, max_files=DEFAULT_MAX_FILES,
                        max_bytes=DEFAULT_MAX_BYTES):
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise ReceiverError("INVALID_RUN_ID")
    _leaf(staging_name)
    if not _int(max_files) or not _int(max_bytes):
        raise ReceiverError("INTEGRITY")
    dest = os.open(dest_root, DIR)
    base = base_frames = stage = frames = None
    try:
        _private_dir(dest)
        mount = fd_mount_id(dest)
        tar = _Tar(stream, guard)
        raw = tar.metadata("C12-EXPECTED.json", framing.DEFAULT_MAX_METADATA_JSON)
        manifest = _json(raw)
        next_map = _manifest(manifest, run_id, max_files, max_bytes)
        index_raw = tar.metadata("C12-SOURCE-INDEX.json", framing.DEFAULT_MAX_METADATA_JSON)
        index = _json(index_raw)
        transfer_count, transfer_bytes = _index(index, manifest)
        base_map = {}
        if base_point is not None:
            base = os.open(base_point, DIR)
            _private_dir(base)
            if fd_mount_id(base) != mount:
                raise ReceiverError("DESTINATION_CHANGED")
            base_map = _manifest(_json(_read_private(base, "expected.json", guard)))
            base_frames = _subdir(base, "frames", mount)
        ref_map = base_map
        if shrink_reference_point is not None:
            ref = os.open(shrink_reference_point, DIR)
            try:
                _private_dir(ref)
                if fd_mount_id(ref) != mount:
                    raise ReceiverError("DESTINATION_CHANGED")
                ref_map = _manifest(_json(_read_private(ref, "expected.json", guard)))
            finally:
                os.close(ref)
        removed = set(ref_map) - set(next_map)
        if removed and not allow_removals:
            raise ReceiverError("SOURCE_FILES_REMOVED")
        if transfer_count != len(next_map) and base is None:
            raise ReceiverError("BASE_POINT_REQUIRED")
        _guard(guard, 4096)
        try:
            os.mkdir(staging_name, 0o700, dir_fd=dest)
        except FileExistsError as exc:
            raise ReceiverError("PUBLICATION_COLLISION") from exc
        stage = _subdir(dest, staging_name, mount)
        _guard(guard, 4096)
        os.mkdir("frames", 0o700, dir_fd=stage)
        frames = _subdir(stage, "frames", mount)
        _write_json_fd(stage, "expected.json", raw, guard)
        _write_json_fd(stage, "source-index.json", index_raw, guard)
        dirty = set()
        for item in index["files"]:
            path = item["path"]
            target = _dirs(frames, path, create=True, guard=guard, dirty=dirty, mount=mount)
            source = None
            try:
                leaf = path.rsplit("/", 1)[-1]
                if path in base_map:
                    source = _dirs(base_frames, path, mount=mount)
                if item["disposition"] == "reuse":
                    if source is None or any(base_map[path][k] != item[k]
                                             for k in ("size", "mtime_ns", "sha256")):
                        raise ReceiverError("INTEGRITY")
                    fd = os.open(leaf, READ, dir_fd=source)
                    try:
                        before = _file_stat(fd, item)
                        os.link(leaf, leaf, src_dir_fd=source, dst_dir_fd=target,
                                follow_symlinks=False)
                        after = os.stat(leaf, dir_fd=target, follow_symlinks=False)
                        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                            raise ReceiverError("INTEGRITY")
                    finally:
                        os.close(fd)
                else:
                    size = tar.header("frames/" + path)
                    if size != item["size"]:
                        raise ReceiverError("INTEGRITY")
                    _guard(guard, size + 4096)
                    fd = os.open(leaf, CREATE, 0o600, dir_fd=target)
                    try:
                        if tar.content(size, fd) != item["sha256"]:
                            raise ReceiverError("INTEGRITY")
                        os.utime(fd, ns=(item["mtime_ns"], item["mtime_ns"]))
                        os.fsync(fd)
                        st = _file_stat(fd, item)
                        if st.st_nlink != 1:
                            raise ReceiverError("INTEGRITY")
                        if source is not None:
                            old = os.stat(leaf, dir_fd=source, follow_symlinks=False)
                            if (st.st_dev, st.st_ino) == (old.st_dev, old.st_ino):
                                raise ReceiverError("INTEGRITY")
                    finally:
                        os.close(fd)
            finally:
                os.close(target)
                if source is not None:
                    os.close(source)
        complete = _json(tar.metadata("C12-COMPLETE", 512))
        digest = hashlib.sha256(raw).hexdigest()
        index_digest = hashlib.sha256(index_raw).hexdigest()
        if complete != {"version": 1, "run_id": run_id, "expected_sha256": digest,
                        "source_index_sha256": index_digest, "transferred_files": transfer_count,
                        "transferred_bytes": transfer_bytes} or any(
                            type(complete.get(k)) is not int
                            for k in ("version", "transferred_files", "transferred_bytes")):
            raise ReceiverError("INTEGRITY")
        tar.finish()
        for path in sorted(dirty, key=lambda value: value.count("/"), reverse=True):
            fd = _dirs(frames, path + "/leaf", mount=mount)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        os.fsync(frames)
        os.fsync(stage)
        transferred_paths = {item["path"] for item in index["files"] if item["disposition"] == "transfer"}
        _verify_frames(frames, manifest, guard, transferred_paths, mount)
        return {"run_id": run_id, "staging_name": staging_name, "manifest": manifest,
                "source_index": index, "expected_sha256": digest,
                "source_index_sha256": index_digest, "reused_files": len(next_map) - transfer_count,
                "transferred_files": transfer_count, "transferred_bytes": transfer_bytes,
                "removed_files": len(removed)}
    finally:
        for fd in (frames, stage, base_frames, base, dest):
            if fd is not None:
                os.close(fd)
def publish_point(dest_root, staging_name, run_id, receipt_dict, *, guard=None,
                  expected_dest_key=None):
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise ReceiverError("INVALID_RUN_ID")
    pending, receipt, point = (f"pending-receipt-{run_id}.json", f"receipt-{run_id}.json",
                               f"point-{run_id}")
    key, digest = write_private_json(dest_root, pending, receipt_dict, guard=guard,
                                     expected_parent_key=expected_dest_key)
    _guard(guard, 0)
    rename_exclusive(dest_root, staging_name, point, expected_parent_key=expected_dest_key)
    _guard(guard, 0)
    rename_exclusive(dest_root, pending, receipt, expected_parent_key=expected_dest_key,
                     expected_obj_key=key)
    return {"point_name": point, "receipt_name": receipt, "receipt_sha256": digest}
