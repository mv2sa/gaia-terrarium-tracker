"""Read-only backup point restoration into a private, independently verified scratch root."""

import errno
import fcntl
import hashlib
import os
import posixpath
import secrets
import stat
import time

from . import admission, framing, receiver

RESTORE_LOCK_FILENAME = ".c14-restore.lock"
RESTORE_RECEIPT_FILENAME = "restore-receipt.json"
MERGE_JOURNAL_FILENAME = "merge-journal.json"
JOURNAL_TMP_FILENAME = ".c14-journal.tmp"


class RestoreError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _contains(a, b):
    return a == b or b.startswith(a.rstrip("/") + "/")


def check_no_overlap(path_a, path_b, *, error_code="ROOT_OVERLAP"):
    try:
        for path in (path_a, path_b):
            if (not isinstance(path, str) or not os.path.isabs(path)
                    or os.path.normpath(path) != path or os.path.realpath(path) != path
                    or not os.path.isdir(path)):
                raise RestoreError("INVALID_INPUT")
        if _contains(path_a, path_b) or _contains(path_b, path_a):
            raise RestoreError(error_code)
        def ancestors(path):
            keys = set()
            while True:
                st = os.stat(path)
                keys.add((st.st_dev, st.st_ino))
                parent = os.path.dirname(path)
                if parent == path:
                    return keys
                path = parent
        a, b = os.stat(path_a), os.stat(path_b)
        if ((a.st_dev, a.st_ino) in ancestors(path_b)
                or (b.st_dev, b.st_ino) in ancestors(path_a)):
            raise RestoreError(error_code)
        dev_a, rel_a = admission.mount_relative_path(path_a)
        dev_b, rel_b = admission.mount_relative_path(path_b)
        if dev_a == dev_b and (_contains(rel_a, rel_b) or _contains(rel_b, rel_a)):
            raise RestoreError(error_code)
    except (OSError, admission.AdmissionError) as exc:
        raise RestoreError("INVALID_INPUT") from exc


def check_no_nested_mounts(root_path, root_mount_id, *, error_code="NESTED_MOUNT",
                           mountinfo_path="/proc/self/mountinfo"):
    del root_mount_id
    try:
        with open(mountinfo_path, encoding="utf-8", errors="surrogateescape") as stream:
            for line in stream:
                entry = admission.parse_mountinfo_line(line)
                if entry is None:
                    raise ValueError("malformed mountinfo")
                point = entry["mount_point"]
                if point != root_path and _contains(root_path, point):
                    raise RestoreError(error_code)
    except (OSError, ValueError, UnicodeError) as exc:
        raise RestoreError("INVALID_INPUT") from exc


def _ancestor_keys(path):
    keys = []
    cur = path
    while True:
        st = os.stat(cur)
        keys.append([st.st_dev, st.st_ino])
        parent = os.path.dirname(cur)
        if parent == cur:
            return keys
        cur = parent


def _mount_prefix_hashes(rel_fs):
    cur = posixpath.normpath(rel_fs)
    hashes = []
    while True:
        hashes.append(hashlib.sha256(os.fsencode(cur)).hexdigest())
        parent = posixpath.dirname(cur)
        if parent == cur:
            return sorted(set(hashes))
        cur = parent


def acquire_scratch_lock(scratch_fd, *, create=True, expected_mount_id=None):
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    if create:
        flags |= os.O_CREAT
    try:
        fd = os.open(RESTORE_LOCK_FILENAME, flags, 0o600, dir_fd=scratch_fd)
    except FileNotFoundError as exc:
        raise RestoreError("SCRATCH_INCOMPLETE") from exc
    try:
        parent_dev = os.fstat(scratch_fd).st_dev
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                or st.st_dev != parent_dev
                or (expected_mount_id is not None
                    and admission.fd_mount_id(fd) != expected_mount_id)):
            raise RestoreError("UNSAFE_LOCK")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RestoreError("SCRATCH_BUSY") from exc
        payload = framing.canonical_json({"pid": os.getpid(), "acquired_ns": time.time_ns()})
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        receiver._write_all(fd, payload)
        os.fsync(fd)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _select(inspected, point):
    problems = inspected["corrupt"] + inspected["incomplete_publications"]
    if point is None:
        if problems:
            raise RestoreError("INTEGRITY")
        if not inspected["verified"]:
            raise RestoreError("POINT_NOT_FOUND")
        return inspected["verified"][-1]
    if not isinstance(point, str) or not admission.RUN_ID_RE.fullmatch(point):
        raise RestoreError("POINT_NOT_FOUND")
    if any(item["run_id"] == point for item in problems):
        raise RestoreError("INTEGRITY")
    for item in inspected["verified"]:
        if item["run_id"] == point:
            return item
    raise RestoreError("POINT_NOT_FOUND")


def _point_data(guard, selected, max_files, max_bytes):
    fd = receiver._subdir(guard._dest_fd, selected["point_name"], guard._mount_id)
    try:
        raw = receiver._read_private(fd, "expected.json", guard.charge)
        digest = hashlib.sha256(raw).hexdigest()
        manifest = receiver._json(raw)
        receiver._manifest(manifest, selected["run_id"], max_files, max_bytes)
        if digest != selected["manifest_sha256"]:
            raise RestoreError("INTEGRITY")
        if selected["has_source_index"]:
            index = receiver._read_private(fd, "source-index.json", guard.charge)
            if hashlib.sha256(index).hexdigest() != selected["source_index_sha256"]:
                raise RestoreError("INTEGRITY")
        return raw, manifest, digest
    finally:
        os.close(fd)


def _check_result(result, run_id, digest, files, total):
    if any(result.get(k) != v for k, v in (
            ("run_id", run_id), ("manifest_sha256", digest), ("files", files), ("bytes", total))):
        raise RestoreError("INTEGRITY")


def _inode_check(frames, manifest, mount, forbidden=()):
    seen = set()
    for item in manifest["files"]:
        parent = receiver._dirs(frames, item["path"], mount=mount)
        try:
            fd = os.open(item["path"].rsplit("/", 1)[-1], receiver.READ, dir_fd=parent)
            try:
                st = receiver._file_stat(fd, item)
                key = (st.st_dev, st.st_ino)
                if (admission.fd_mount_id(fd) != mount or st.st_nlink != 1
                        or key in seen or key in forbidden):
                    raise RestoreError("INTEGRITY")
                seen.add(key)
            finally:
                os.close(fd)
        finally:
            os.close(parent)
    return seen


def _copy_frame(src_frames, dst_frames, item, dest_guard, scratch_guard, dirty, source_inodes,
                scratch_inodes):
    path = item["path"]
    source = receiver._dirs(src_frames, path, mount=dest_guard._mount_id)
    target = None
    src = dst = None
    try:
        target = receiver._dirs(dst_frames, path, create=True, guard=scratch_guard.charge,
                                dirty=dirty, mount=scratch_guard._mount_id)
        leaf = path.rsplit("/", 1)[-1]
        src = os.open(leaf, receiver.READ, dir_fd=source)
        before = receiver._file_stat(src, item)
        if admission.fd_mount_id(src) != dest_guard._mount_id:
            raise RestoreError("INTEGRITY")
        source_inodes.add((before.st_dev, before.st_ino))
        scratch_guard.charge(item["size"] + 4096)
        dst = os.open(leaf, receiver.CREATE, 0o600, dir_fd=target)
        if admission.fd_mount_id(dst) != scratch_guard._mount_id:
            raise RestoreError("INTEGRITY")
        digest, count = hashlib.sha256(), 0
        while True:
            scratch_guard.charge(0)
            data = os.read(src, receiver.CHUNK)
            if not data:
                break
            count += len(data)
            if count > item["size"]:
                raise RestoreError("SOURCE_CHANGED")
            digest.update(data)
            receiver._write_all(dst, data)
        if receiver.object_key(os.fstat(src)) != receiver.object_key(before):
            raise RestoreError("SOURCE_CHANGED")
        if count != item["size"] or digest.hexdigest() != item["sha256"]:
            raise RestoreError("INTEGRITY")
        os.utime(dst, ns=(item["mtime_ns"], item["mtime_ns"]))
        os.fsync(dst)
        st = receiver._file_stat(dst, item)
        key = (st.st_dev, st.st_ino)
        if st.st_nlink != 1 or key in source_inodes or key in scratch_inodes:
            raise RestoreError("INTEGRITY")
        scratch_inodes.add(key)
    finally:
        for fd in (dst, src, target, source):
            if fd is not None:
                os.close(fd)


def _stage_files(dest_guard, scratch_guard, selected, name, raw, manifest):
    src_point = receiver._subdir(dest_guard._dest_fd, selected["point_name"], dest_guard._mount_id)
    src_frames = stage = frames = None
    try:
        src_frames = receiver._subdir(src_point, "frames", dest_guard._mount_id)
        scratch_guard.charge(4096)
        os.mkdir(name, 0o700, dir_fd=scratch_guard._dest_fd)
        stage = receiver._subdir(scratch_guard._dest_fd, name, scratch_guard._mount_id)
        scratch_guard.charge(4096)
        os.mkdir("frames", 0o700, dir_fd=stage)
        frames = receiver._subdir(stage, "frames", scratch_guard._mount_id)
        receiver._write_json_fd(stage, "expected.json", raw, scratch_guard.charge)
        dirty, source_inodes, scratch_inodes = set(), set(), set()
        for item in manifest["files"]:
            _copy_frame(src_frames, frames, item, dest_guard, scratch_guard, dirty, source_inodes,
                        scratch_inodes)
        for path in sorted(dirty, key=lambda p: p.count("/"), reverse=True):
            fd = receiver._dirs(frames, path + "/leaf", mount=scratch_guard._mount_id)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        os.fsync(frames)
        os.fsync(stage)
        return source_inodes
    finally:
        for fd in (frames, stage, src_frames, src_point):
            if fd is not None:
                os.close(fd)


def stage_restore(dest_root, scratch_root, *, point=None,
                  min_free_bytes=admission.DEFAULT_MIN_FREE_BYTES,
                  min_free_inodes=admission.DEFAULT_MIN_FREE_INODES, max_allocated_bytes=None,
                  max_files=receiver.DEFAULT_MAX_FILES, max_bytes=receiver.DEFAULT_MAX_BYTES,
                  deadline=None, mount_witness=None, check_quota=False, allow_unknown_quota=False):
    if type(max_files) is not int or max_files <= 0 or type(max_bytes) is not int or max_bytes < 0:
        raise RestoreError("INVALID_INPUT")
    check_no_overlap(dest_root, scratch_root, error_code="DEST_SCRATCH_OVERLAP")
    try:
        with admission.DestinationGuard(dest_root, lock="shared", min_free_bytes=0,
                                        min_free_inodes=0, deadline=deadline,
                                        require_private_root=True) as dest:
            with admission.DestinationGuard(
                    scratch_root, lock=False, min_free_bytes=min_free_bytes,
                    min_free_inodes=min_free_inodes, max_allocated_bytes=max_allocated_bytes,
                    deadline=deadline, mount_witness=mount_witness, check_quota=check_quota,
                    allow_unknown_quota=allow_unknown_quota, require_private_root=True) as scratch:
                check_no_nested_mounts(dest.dest_root, dest._mount_id,
                                       error_code="DEST_NESTED_MOUNT")
                check_no_nested_mounts(scratch.dest_root, scratch._mount_id,
                                       error_code="SCRATCH_NESTED_MOUNT")
                if set(os.listdir(scratch._dest_fd)) - {RESTORE_LOCK_FILENAME}:
                    raise RestoreError("SCRATCH_NOT_EMPTY")
                lock = acquire_scratch_lock(scratch._dest_fd, create=True,
                                            expected_mount_id=scratch._mount_id)
                try:
                    return _stage_locked(dest, scratch, point, max_files, max_bytes,
                                         max_allocated_bytes)
                finally:
                    os.close(lock)
    except (admission.AdmissionError, receiver.ReceiverError, framing.FramingError) as exc:
        raise RestoreError(exc.code) from exc
    except OSError as exc:
        code = "INSUFFICIENT_SPACE" if exc.errno in (errno.ENOSPC, errno.EDQUOT) else "WRITE_FAILED"
        raise RestoreError(code) from exc
    except (ValueError, TypeError) as exc:
        raise RestoreError("INVALID_INPUT") from exc


def _stage_locked(dest, scratch, point, max_files, max_bytes, max_allocated_bytes):
    check_no_nested_mounts(dest.dest_root, dest._mount_id, error_code="DEST_NESTED_MOUNT")
    check_no_nested_mounts(scratch.dest_root, scratch._mount_id, error_code="SCRATCH_NESTED_MOUNT")
    if set(os.listdir(scratch._dest_fd)) - {RESTORE_LOCK_FILENAME}:
        raise RestoreError("SCRATCH_NOT_EMPTY")
    selected = _select(dest.inspect_points(), point)
    raw, manifest, digest = _point_data(dest, selected, max_files, max_bytes)
    run_id = selected["run_id"]
    files = manifest["files"]
    total = sum(item["size"] for item in files)
    source_path = os.path.join(dest.dest_root, selected["point_name"])
    result = receiver.verify_point(source_path, guard=scratch.charge, check_hashes=False)
    _check_result(result, run_id, digest, len(files), total)
    dirs = {"/".join(item["path"].split("/")[:n]) for item in files
            for n in range(1, len(item["path"].split("/")))}
    scratch.scan_usage()
    scratch.check_quota()
    inodes = len(files) + len(dirs) + 4
    scratch.check_space(total + inodes * 4096, additional_inodes=inodes)
    if max_allocated_bytes is not None and scratch.stats["observed_bytes"] + total > max_allocated_bytes:
        raise RestoreError("ALLOCATION_CAP")
    restore_id = secrets.token_hex(16)
    name = f"pending-restore-{restore_id}"
    source_inodes = _stage_files(dest, scratch, selected, name, raw, manifest)
    pending_path = os.path.join(scratch.dest_root, name)
    result = receiver.verify_point(pending_path, guard=scratch.charge, check_hashes=True)
    _check_result(result, run_id, digest, len(files), total)
    stage = receiver._subdir(scratch._dest_fd, name, scratch._mount_id)
    try:
        frames = receiver._subdir(stage, "frames", scratch._mount_id)
        try:
            _inode_check(frames, manifest, scratch._mount_id, source_inodes)
        finally:
            os.close(frames)
    finally:
        os.close(stage)
    dest.revalidate()
    scratch.revalidate()
    scratch.scan_usage()
    scratch.check_space()
    dest_mm, dest_rel = admission.mount_relative_path(dest.dest_root)
    receipt = {"version": 1, "status": "VERIFIED_SCRATCH_RESTORE", "restore_id": restore_id,
               "run_id": run_id, "source_status": selected["status"],
               "source_manifest_sha256": selected["manifest_sha256"],
               "source_dest_key": list(dest.dest_key[:2]),
               "source_dest_ancestors": _ancestor_keys(dest.dest_root),
               "source_dest_mount_major_minor": dest_mm,
               "source_dest_mount_relpath_sha256": hashlib.sha256(os.fsencode(dest_rel)).hexdigest(),
               "source_dest_mount_prefix_sha256s": _mount_prefix_hashes(dest_rel),
               "manifest_sha256": digest,
               "files": len(files), "bytes": total, "inventory_ns": manifest["inventory_ns"],
               "staged_ns": time.time_ns(), "hashes_verified": True,
               "disjoint_inodes_verified": True, "nlink_one_verified": True}
    pending = f"pending-restore-receipt-{restore_id}.json"
    key, receipt_sha = receiver.write_private_json(scratch.dest_root, pending, receipt,
                                                  guard=scratch.charge,
                                                  expected_parent_key=scratch.dest_key)
    receiver.rename_exclusive(scratch.dest_root, name, f"point-{run_id}",
                              expected_parent_key=scratch.dest_key)
    receiver.rename_exclusive(scratch.dest_root, pending, RESTORE_RECEIPT_FILENAME,
                              expected_parent_key=scratch.dest_key, expected_obj_key=key)
    return {"ok": True, "restore_id": restore_id, "run_id": run_id,
            "source_status": selected["status"], "files": len(files), "bytes": total,
            "manifest_sha256": digest, "receipt_sha256": receipt_sha, "hashes_verified": True,
            "disjoint_inodes_verified": True, "nlink_one_verified": True, "allocation": scratch.stats}


_RECEIPT_KEYS = {"version", "status", "restore_id", "run_id", "source_status",
                 "source_manifest_sha256", "source_dest_key", "source_dest_ancestors",
                 "source_dest_mount_major_minor", "source_dest_mount_relpath_sha256",
                 "source_dest_mount_prefix_sha256s", "manifest_sha256", "files", "bytes",
                 "inventory_ns", "staged_ns", "hashes_verified", "disjoint_inodes_verified",
                 "nlink_one_verified"}


def _valid_pair(pair):
    return isinstance(pair, list) and len(pair) == 2 and all(type(v) is int and v >= 0 for v in pair)


def _valid_receipt(r):
    if not isinstance(r, dict) or set(r) != _RECEIPT_KEYS:
        return False
    if (type(r["version"]) is not int or r["version"] != 1
            or r["status"] != "VERIFIED_SCRATCH_RESTORE"
            or r["source_status"] not in admission.VERIFIED_RECEIPT_STATUSES):
        return False
    if any(not isinstance(r[k], str) or not admission.RUN_ID_RE.fullmatch(r[k])
           for k in ("restore_id", "run_id")):
        return False
    if any(not isinstance(r[k], str) or not admission.SHA256_RE.fullmatch(r[k])
           for k in ("source_manifest_sha256", "manifest_sha256",
                     "source_dest_mount_relpath_sha256")):
        return False
    if r["manifest_sha256"] != r["source_manifest_sha256"]:
        return False
    if any(type(r[k]) is not int or r[k] < 0 for k in ("files", "bytes", "inventory_ns", "staged_ns")):
        return False
    ancestors = r["source_dest_ancestors"]
    prefixes = r["source_dest_mount_prefix_sha256s"]
    return (_valid_pair(r["source_dest_key"])
            and isinstance(ancestors, list) and bool(ancestors)
            and all(_valid_pair(item) for item in ancestors)
            and r["source_dest_key"] in ancestors
            and isinstance(r["source_dest_mount_major_minor"], str)
            and bool(r["source_dest_mount_major_minor"])
            and isinstance(prefixes, list) and bool(prefixes)
            and all(isinstance(h, str) and bool(admission.SHA256_RE.fullmatch(h)) for h in prefixes)
            and r["source_dest_mount_relpath_sha256"] in prefixes
            and all(r[k] is True for k in ("hashes_verified", "disjoint_inodes_verified",
                                          "nlink_one_verified")))


def verify_scratch_restore(scratch_root, *, check_hashes=True, deadline=None, allow_journal=True):
    try:
        with admission.DestinationGuard(scratch_root, lock=False, min_free_bytes=0,
                                        min_free_inodes=0, deadline=deadline,
                                        require_private_root=True) as scratch:
            check_no_nested_mounts(scratch_root, scratch._mount_id, error_code="SCRATCH_NESTED_MOUNT")
            names = set(os.listdir(scratch._dest_fd))
            if (RESTORE_RECEIPT_FILENAME not in names
                    or any(n.startswith("pending-restore-") for n in names)):
                raise RestoreError("SCRATCH_INCOMPLETE")
            raw = admission.DestinationGuard._read_private(scratch._dest_fd,
                                                          RESTORE_RECEIPT_FILENAME, 65536)
            receipt = framing.parse_strict_json(raw, max_bytes=65536)
            if not _valid_receipt(receipt):
                raise RestoreError("INTEGRITY")
            run_id = receipt["run_id"]
            name = f"point-{run_id}"
            if name not in names:
                raise RestoreError("SCRATCH_INCOMPLETE")
            allowed = {RESTORE_LOCK_FILENAME, RESTORE_RECEIPT_FILENAME, name}
            if allow_journal:
                allowed.update((MERGE_JOURNAL_FILENAME, JOURNAL_TMP_FILENAME))
            if names - allowed:
                raise RestoreError("INTEGRITY")
            for sibling in (names & {RESTORE_LOCK_FILENAME, MERGE_JOURNAL_FILENAME,
                                     JOURNAL_TMP_FILENAME}):
                st = os.stat(sibling, dir_fd=scratch._dest_fd, follow_symlinks=False)
                if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                        or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                        or st.st_dev != scratch.dest_key[0]):
                    raise RestoreError("INTEGRITY")
            result = receiver.verify_point(os.path.join(scratch_root, name), guard=scratch.charge,
                                           check_hashes=bool(check_hashes))
            _check_result(result, run_id, receipt["manifest_sha256"], receipt["files"],
                          receipt["bytes"])
            point = receiver._subdir(scratch._dest_fd, name, scratch._mount_id)
            try:
                if set(os.listdir(point)) != {"frames", "expected.json"}:
                    raise RestoreError("INTEGRITY")
                expected_raw = receiver._read_private(point, "expected.json", scratch.charge)
                if hashlib.sha256(expected_raw).hexdigest() != receipt["manifest_sha256"]:
                    raise RestoreError("INTEGRITY")
                manifest = receiver._json(expected_raw)
                receiver._manifest(manifest, run_id)
                if manifest["inventory_ns"] != receipt["inventory_ns"]:
                    raise RestoreError("INTEGRITY")
                frames = receiver._subdir(point, "frames", scratch._mount_id)
                try:
                    _inode_check(frames, manifest, scratch._mount_id)
                finally:
                    os.close(frames)
            finally:
                os.close(point)
            scratch.revalidate()
            return {"ok": True, "receipt": receipt, "manifest": manifest, "run_id": run_id,
                    "restore_id": receipt["restore_id"], "point_name": name,
                    "manifest_sha256": receipt["manifest_sha256"], "files": len(manifest["files"]),
                    "bytes": receipt["bytes"], "hashes_verified": bool(check_hashes),
                    "nlink_one_verified": True, "scratch_key": scratch.dest_key}
    except (admission.AdmissionError, receiver.ReceiverError) as exc:
        raise RestoreError(exc.code) from exc
    except (OSError, ValueError, TypeError, framing.FramingError) as exc:
        raise RestoreError("INTEGRITY") from exc
