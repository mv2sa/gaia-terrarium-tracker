"""Read-only source inventory and incremental camera-frame capture."""

import hashlib
import io
import json
import os
import re
import stat
import subprocess
import tarfile
import time

from .admission import AdmissionError, fd_mount_id, parse_mountinfo_line
from .camera_contract import ContractError, classify_directory_entry, validate_relative_frame_path
from .framing import canonical_json, validate_run_id

CHUNK = 65536
DEFAULT_MAX_FILES = 100000
DEFAULT_MAX_BYTES = 100 * 2**30
SOURCE_IDENTITY_FIELDS = ("size", "mtime_ns", "ctime_ns", "dev", "ino", "uid", "mode")
_DIR_FLAGS = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
_SHA = re.compile(r"[0-9a-f]{64}\Z")


class SourceError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def file_metadata(st):
    return (st.st_dev, st.st_ino, st.st_uid, st.st_mode, st.st_size,
            st.st_mtime_ns, st.st_ctime_ns, st.st_nlink)


def open_source_root(root_path):
    fd = None
    try:
        path = os.fspath(root_path)
        if (not isinstance(path, str) or not os.path.isabs(path)
                or os.path.normpath(path) != path or os.path.realpath(path) != path):
            raise ValueError
        fd = os.open("/", _DIR_FLAGS)
        for part in path.strip("/").split("/") if path != "/" else ():
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd, file_metadata(os.fstat(fd)), fd_mount_id(fd)
    except (OSError, ValueError, TypeError, AdmissionError) as exc:
        if fd is not None:
            os.close(fd)
        raise SourceError("SOURCE_ROOT_INVALID") from exc


def verify_no_nested_mounts(root_path, root_mount_id, *, mountinfo_path="/proc/self/mountinfo"):
    del root_mount_id
    try:
        with open(mountinfo_path, encoding="utf-8", errors="surrogateescape") as stream:
            for line in stream:
                entry = parse_mountinfo_line(line)
                if entry is None:
                    raise ValueError("malformed mountinfo")
                point = entry["mount_point"]
                if point != root_path and (root_path == "/" or
                                           point.startswith(root_path.rstrip("/") + "/")):
                    raise SourceError("SOURCE_NESTED_MOUNT")
    except (OSError, ValueError) as exc:
        raise SourceError("SOURCE_ROOT_INVALID") from exc


def resolve_docker_timelapse_root(container_name="gaia",
                                  expected_root_sha256_prefix=None):
    template = ('{{.State.Running}}{{"\\n"}}'
                '{{range .Config.Env}}{{if eq . "TIMELAPSE_DIR=/data/timelapse"}}'
                '{{.}}{{"\\n"}}{{end}}{{end}}'
                '{{range .Mounts}}{{if eq .Destination "/data/timelapse"}}'
                '{{json .}}{{"\\n"}}{{end}}{{end}}')
    args = ["/usr/bin/docker", "--config", "/nonexistent-gaia-metadata-only", "--host",
            "unix:///var/run/docker.sock", "inspect", "--type", "container", "--format",
            template, container_name]
    try:
        # A temporary file bounds memory even when a misbehaving process writes excessive output.
        import tempfile
        with tempfile.TemporaryFile() as output:
            proc = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=output,
                                  stderr=subprocess.DEVNULL, timeout=10, check=True,
                                  env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent"})
            del proc
            output.seek(0)
            raw = output.read(16385)
        if len(raw) > 16384:
            raise ValueError
        lines = raw.decode("utf-8").splitlines()
        if len(lines) != 3 or lines[:2] != ["true", "TIMELAPSE_DIR=/data/timelapse"]:
            raise ValueError
        mount = json.loads(lines[2])
        root = mount["Source"]
        if (mount["Type"] != "bind" or mount["Destination"] != "/data/timelapse"
                or not isinstance(root, str) or not root or
                (expected_root_sha256_prefix is not None and
                 (not isinstance(expected_root_sha256_prefix, str)
                  or not re.fullmatch(r"[0-9a-f]{12,64}", expected_root_sha256_prefix)
                  or not hashlib.sha256(root.encode()).hexdigest().startswith(
                      expected_root_sha256_prefix)))):
            raise ValueError
        return root
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError,
            UnicodeError) as exc:
        raise SourceError("SOURCE_BINDING_INVALID") from exc


def scan_source_inventory(root_fd, root_mount_id, *, check=None, max_files=DEFAULT_MAX_FILES,
                          max_bytes=DEFAULT_MAX_BYTES):
    files, dirs, total = {}, {}, 0
    root_dev = os.fstat(root_fd).st_dev

    def visit(fd, parts):
        nonlocal total
        if check:
            check()
        before = file_metadata(os.fstat(fd))
        if fd_mount_id(fd) != root_mount_id:
            raise SourceError("SOURCE_INVALID_TYPE")
        names = sorted(os.listdir(fd))
        dirs["/".join(parts)] = (before, names)
        for name in names:
            if check:
                check()
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            is_dir = stat.S_ISDIR(st.st_mode)
            if st.st_dev != root_dev or not (is_dir or stat.S_ISREG(st.st_mode)):
                raise SourceError("SOURCE_INVALID_TYPE")
            try:
                kind = classify_directory_entry(len(parts), name, date_parts=parts, is_dir=is_dir)
            except ContractError as exc:
                raise SourceError(exc.code) from exc
            path = "/".join((*parts, name))
            if kind == "date_dir":
                child = os.open(name, _DIR_FLAGS, dir_fd=fd)
                try:
                    if file_metadata(os.fstat(child)) != file_metadata(st):
                        raise SourceError("SOURCE_CHANGED")
                    visit(child, (*parts, name))
                finally:
                    os.close(child)
            elif kind == "frame":
                files[path] = file_metadata(st)
                total += st.st_size
                if len(files) > max_files:
                    raise SourceError("SOURCE_FILE_LIMIT")
                if total > max_bytes:
                    raise SourceError("SOURCE_BYTE_LIMIT")
        if file_metadata(os.fstat(fd)) != before or sorted(os.listdir(fd)) != names:
            raise SourceError("SOURCE_CHANGED")

    try:
        visit(root_fd, ())
    except SourceError:
        raise
    except (OSError, AdmissionError) as exc:
        raise SourceError("SOURCE_CHANGED") from exc
    if not files:
        raise SourceError("SOURCE_EMPTY")
    return files, dirs, total


def _open_payload(root_fd, relpath, root_mount_id, dirs):
    parts = relpath.split("/")
    fd = os.dup(root_fd)
    try:
        for i, part in enumerate(parts[:-1]):
            path = "/".join(parts[:i])
            if (file_metadata(os.fstat(fd)) != dirs[path][0]
                    or fd_mount_id(fd) != root_mount_id):
                raise SourceError("SOURCE_CHANGED")
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        if (file_metadata(os.fstat(fd)) != dirs["/".join(parts[:-1])][0]
                or fd_mount_id(fd) != root_mount_id):
            raise SourceError("SOURCE_CHANGED")
        leaf = os.open(parts[-1], _FILE_FLAGS, dir_fd=fd)
        try:
            if not stat.S_ISREG(os.fstat(leaf).st_mode) or fd_mount_id(leaf) != root_mount_id:
                raise SourceError("SOURCE_INVALID_TYPE")
            return leaf
        except BaseException:
            os.close(leaf)
            raise
    except (OSError, KeyError, AdmissionError) as exc:
        raise SourceError("SOURCE_CHANGED") from exc
    finally:
        os.close(fd)


class HashedReader:
    def __init__(self, fd, check, expected_size):
        self.fd, self.check, self.size = fd, check, expected_size
        self.count = 0
        self.hash = hashlib.sha256()

    def read(self, size):
        if self.check:
            self.check()
        if size == 0:
            return b""
        if size < 0:
            size = CHUNK
        data = os.read(self.fd, min(size, CHUNK, self.size - self.count + 1))
        self.count += len(data)
        if (not data and self.count < self.size) or self.count > self.size:
            raise SourceError("SOURCE_CHANGED")
        self.hash.update(data)
        return data


class FullWriter:
    def __init__(self, out, check):
        self.out, self.check = out, check

    def write(self, data):
        view = memoryview(data)
        while view:
            if self.check:
                self.check()
            count = self.out.write(view)
            if isinstance(count, bool) or not isinstance(count, int) or not 0 < count <= len(view):
                raise SourceError("SOURCE_WRITE_FAILED")
            view = view[count:]
        return len(data)

    def flush(self):
        if hasattr(self.out, "flush"):
            self.out.flush()


def _identity(meta):
    return dict(zip(SOURCE_IDENTITY_FIELDS, (meta[4], meta[5], meta[6], *meta[:4])))


def _prior(mode, prior):
    if mode not in ("full", "bind", "incremental"):
        raise SourceError("SOURCE_INVALID_MODE")
    if mode == "full":
        if prior is not None:
            raise SourceError("SOURCE_INVALID_INDEX")
        return {}
    if not isinstance(prior, dict):
        raise SourceError("SOURCE_INVALID_INDEX")
    fields = ("size", "mtime_ns") if mode == "bind" else SOURCE_IDENTITY_FIELDS
    try:
        for path, item in prior.items():
            validate_relative_frame_path(path)
            if (not isinstance(item, dict) or set(item) != {*fields, "sha256"}
                    or any(not isinstance(item[k], int) or isinstance(item[k], bool)
                           for k in fields)
                    or item["size"] < 0 or not isinstance(item["sha256"], str)
                    or not _SHA.fullmatch(item["sha256"])):
                raise ValueError
    except (ContractError, ValueError, TypeError):
        raise SourceError("SOURCE_INVALID_INDEX") from None
    return prior


def _same(meta, prior):
    return all(prior.get(k) == v for k, v in _identity(meta).items())


def _scan_root(path, check, max_files, max_bytes):
    fd, root_meta, mount = open_source_root(path)
    try:
        verify_no_nested_mounts(os.fspath(path), mount)
        files, dirs, total = scan_source_inventory(fd, mount, check=check, max_files=max_files,
                                                  max_bytes=max_bytes)
        if dirs[""][0] != root_meta:
            raise SourceError("SOURCE_CHANGED")
        return fd, root_meta, mount, files, dirs, total
    except BaseException:
        os.close(fd)
        raise


def plan_capture(root_path, *, mode="incremental", prior_index=None, max_files=DEFAULT_MAX_FILES,
                 max_bytes=DEFAULT_MAX_BYTES, check=None):
    prior = _prior(mode, prior_index)
    fd, _, _, files, _, total = _scan_root(root_path, check, max_files, max_bytes)
    try:
        added = len(files.keys() - prior.keys())
        removed = len(prior.keys() - files.keys())
        reused = sum(mode == "incremental" and path in prior and _same(meta, prior[path])
                     for path, meta in files.items())
        changed = len(files) - added - reused
        return {"mode": mode, "files": len(files), "bytes": total, "reuse_count": reused,
                "transfer_count": len(files) - reused, "added_count": added,
                "changed_count": changed, "removed_count": removed}
    finally:
        os.close(fd)


def _hash_file(root_fd, path, mount, dirs, meta, check):
    fd = _open_payload(root_fd, path, mount, dirs)
    try:
        if file_metadata(os.fstat(fd)) != meta:
            raise SourceError("SOURCE_CHANGED")
        reader = HashedReader(fd, check, meta[4])
        while reader.read(CHUNK):
            pass
        if file_metadata(os.fstat(fd)) != meta:
            raise SourceError("SOURCE_CHANGED")
        return reader.hash.hexdigest()
    finally:
        os.close(fd)


def _add(tar, name, data, mtime=0):
    info = tarfile.TarInfo(name)
    info.size, info.mtime = len(data), mtime
    info.mode, info.uid, info.gid, info.uname, info.gname = 0o600, 0, 0, "", ""
    info.type = tarfile.REGTYPE
    tar.addfile(info, io.BytesIO(data))


def capture_incremental(root_path, out_stream, run_id, *, mode="incremental", prior_index=None,
                        provenance=None, check=None, binding_check=None,
                        max_files=DEFAULT_MAX_FILES, max_bytes=DEFAULT_MAX_BYTES):
    validate_run_id(run_id)
    prior = _prior(mode, prior_index)
    fd, root_meta, mount, files, dirs, total = _scan_root(root_path, check, max_files, max_bytes)
    inventory_ns = time.time_ns()

    def revalidate():
        verify_no_nested_mounts(os.fspath(root_path), mount)
        other, other_meta, other_mount = open_source_root(root_path)
        try:
            if other_meta != root_meta or other_mount != mount:
                raise SourceError("SOURCE_CHANGED")
        finally:
            os.close(other)
        if scan_source_inventory(fd, mount, check=check, max_files=max_files,
                                 max_bytes=max_bytes) != (files, dirs, total):
            raise SourceError("SOURCE_CHANGED")
        if binding_check:
            binding_check()

    try:
        if binding_check:
            binding_check()
        items, opened, read_bytes = [], 0, 0
        for path, meta in sorted(files.items()):
            old = prior.get(path)
            if mode == "incremental" and old is not None and _same(meta, old):
                digest, disposition = old["sha256"], "reuse"
            else:
                digest = _hash_file(fd, path, mount, dirs, meta, check)
                opened += 1
                read_bytes += meta[4]
                disposition = ("reuse" if mode == "bind" and old is not None
                               and old["size"] == meta[4] and old["mtime_ns"] == meta[5]
                               and old["sha256"] == digest else "transfer")
            items.append({"path": path, **_identity(meta), "sha256": digest,
                          "disposition": disposition})
        revalidate()
        transferred = [item for item in items if item["disposition"] == "transfer"]
        wire = sum(item["size"] for item in transferred)
        stats = {"payload_files_opened": opened, "source_payload_bytes_read": read_bytes + wire,
                 "wire_payload_bytes_sent": wire, "unchanged_reused_files": len(items) - len(transferred),
                 "transferred_files": len(transferred), "total_files": len(items)}
        expected = {"version": 1, "run_id": run_id, "inventory_ns": inventory_ns,
                    "files": [{k: item[k] for k in ("path", "size", "mtime_ns", "sha256")}
                              for item in items]}
        if provenance is not None:
            expected["provenance"] = provenance
        index = {"version": 1, "run_id": run_id, "mode": mode, "inventory_ns": inventory_ns,
                 "stats": stats, "files": items}
        expected_bytes, index_bytes = canonical_json(expected), canonical_json(index)
        expected_sha = hashlib.sha256(expected_bytes).hexdigest()
        index_sha = hashlib.sha256(index_bytes).hexdigest()
        with tarfile.open(fileobj=FullWriter(out_stream, check), mode="w|",
                          format=tarfile.USTAR_FORMAT, bufsize=CHUNK) as tar:
            _add(tar, "C12-EXPECTED.json", expected_bytes)
            _add(tar, "C12-SOURCE-INDEX.json", index_bytes)
            for item in transferred:
                path, meta = item["path"], files[item["path"]]
                leaf = _open_payload(fd, path, mount, dirs)
                try:
                    if file_metadata(os.fstat(leaf)) != meta:
                        raise SourceError("SOURCE_CHANGED")
                    reader = HashedReader(leaf, check, item["size"])
                    name = "frames/" + path
                    if len(path.rsplit("/", 1)[-1].encode("utf-8")) > 100 or len(name.encode("utf-8")) > 255:
                        record = f" path={name}\n".encode("utf-8")
                        size = len(record) + 1
                        while len(str(size).encode("ascii")) + len(record) != size:
                            size = len(str(size).encode("ascii")) + len(record)
                        data = str(size).encode("ascii") + record
                        header = tarfile.TarInfo("PaxHeader/frame")
                        header.type, header.size, header.mode = tarfile.XHDTYPE, len(data), 0o600
                        header.uid, header.gid, header.uname, header.gname, header.mtime = 0, 0, "", "", 0
                        tar.addfile(header, io.BytesIO(data))
                        name = "frames/" + path[:80]
                        while len(name.encode("utf-8")) > 100:
                            name = name[:-1]
                    info = tarfile.TarInfo(name)
                    info.size, info.mtime = item["size"], item["mtime_ns"] // 1_000_000_000
                    info.mode, info.uid, info.gid, info.uname, info.gname = 0o600, 0, 0, "", ""
                    info.type = tarfile.REGTYPE
                    tar.addfile(info, reader)
                    if (reader.count != item["size"] or reader.hash.hexdigest() != item["sha256"]
                            or reader.read(1) or file_metadata(os.fstat(leaf)) != meta):
                        raise SourceError("SOURCE_CHANGED")
                finally:
                    os.close(leaf)
            revalidate()
            completion = {"version": 1, "run_id": run_id, "expected_sha256": expected_sha,
                          "source_index_sha256": index_sha, "transferred_files": len(transferred),
                          "transferred_bytes": wire}
            _add(tar, "C12-COMPLETE", canonical_json(completion))
        return {"run_id": run_id, "mode": mode, "inventory_ns": inventory_ns,
                "total_bytes": total, **stats, "expected_sha256": expected_sha,
                "source_index_sha256": index_sha}
    finally:
        os.close(fd)
