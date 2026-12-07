"""Read-only merge preview and plan-bound non-destructive merge for staged camera restores."""

import ctypes
import errno
import fcntl
import hashlib
import os
import re
import secrets
import stat
import time

from . import admission, framing, receiver
from .restore_stage import (
    JOURNAL_TMP_FILENAME, MERGE_JOURNAL_FILENAME, RestoreError, _ancestor_keys,
    _mount_prefix_hashes, acquire_scratch_lock, check_no_nested_mounts, check_no_overlap,
    verify_scratch_restore,
)

_CODE_RE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")

_IDENTITY_KEYS = {"dev", "ino", "root_sha256", "mount_major_minor", "mount_relpath_sha256"}
_JOURNAL_KEYS = {
    "version", "merge_id", "status", "run_id", "restore_id", "manifest_sha256", "plan_sha256",
    "scratch_identity", "target_identity", "plan_states", "completed_mask",
    "last_error", "started_ns", "updated_ns",
}
_JOURNAL_STATUSES = frozenset({"in_progress", "interrupted", "completed"})


def _check_target_dir_stat(st, target_dev):
    if st.st_dev != target_dev:
        raise RestoreError("TARGET_NESTED_MOUNT")
    if not stat.S_ISDIR(st.st_mode):
        raise RestoreError("TARGET_INVALID_TYPE")
    if st.st_uid != os.geteuid() or (st.st_mode & 0o022):
        raise RestoreError("UNSAFE_TARGET")


def _check_not_source_dest(target_root, target_fd, receipt):
    dest_key = tuple(receipt["source_dest_key"])
    dest_ancestors = {tuple(item) for item in receipt["source_dest_ancestors"]}
    target_ancestors = {tuple(item) for item in _ancestor_keys(target_root)}
    tst = os.fstat(target_fd)
    if dest_key in target_ancestors or (tst.st_dev, tst.st_ino) in dest_ancestors:
        raise RestoreError("TARGET_DEST_OVERLAP")
    target_mm, target_rel = admission.mount_relative_path(target_root)
    if target_mm == receipt["source_dest_mount_major_minor"]:
        target_hash = hashlib.sha256(os.fsencode(target_rel)).hexdigest()
        target_prefixes = set(_mount_prefix_hashes(target_rel))
        if (receipt["source_dest_mount_relpath_sha256"] in target_prefixes
                or target_hash in set(receipt["source_dest_mount_prefix_sha256s"])):
            raise RestoreError("TARGET_DEST_OVERLAP")


def _root_identity(path_str, fd):
    st = os.fstat(fd)
    mm, rel_fs = admission.mount_relative_path(path_str)
    return {"dev": st.st_dev, "ino": st.st_ino, "mount_major_minor": mm,
            "root_sha256": hashlib.sha256(os.fsencode(path_str)).hexdigest(),
            "mount_relpath_sha256": hashlib.sha256(os.fsencode(rel_fs)).hexdigest()}


def _valid_identity(obj):
    return (isinstance(obj, dict) and set(obj) == _IDENTITY_KEYS
            and all(type(obj[k]) is int and obj[k] >= 0 for k in ("dev", "ino"))
            and isinstance(obj["mount_major_minor"], str) and bool(obj["mount_major_minor"])
            and all(isinstance(obj[k], str) and bool(admission.SHA256_RE.fullmatch(obj[k]))
                    for k in ("root_sha256", "mount_relpath_sha256")))


def _valid_journal(obj):
    if not isinstance(obj, dict) or set(obj) != _JOURNAL_KEYS:
        return False
    if (type(obj["version"]) is not int or obj["version"] != 1
            or obj["status"] not in _JOURNAL_STATUSES):
        return False
    if any(not isinstance(obj[k], str) or not admission.RUN_ID_RE.fullmatch(obj[k])
           for k in ("merge_id", "run_id", "restore_id")):
        return False
    if any(not isinstance(obj[k], str) or not admission.SHA256_RE.fullmatch(obj[k])
           for k in ("manifest_sha256", "plan_sha256")):
        return False
    if not (_valid_identity(obj["scratch_identity"]) and _valid_identity(obj["target_identity"])):
        return False
    if any(type(obj[k]) is not int or obj[k] < 0 for k in ("started_ns", "updated_ns")):
        return False
    if obj["last_error"] is not None and not isinstance(obj["last_error"], str):
        return False
    states, mask = obj["plan_states"], obj["completed_mask"]
    if (not isinstance(states, str) or not isinstance(mask, str)
            or any(c not in "012" for c in states) or any(c not in "01" for c in mask)
            or len(mask) != states.count("0")):
        return False
    return True


def _read_journal(scratch_fd):
    try:
        os.stat(MERGE_JOURNAL_FILENAME, dir_fd=scratch_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    try:
        raw = admission.DestinationGuard._read_private(
            scratch_fd, MERGE_JOURNAL_FILENAME, framing.DEFAULT_MAX_METADATA_JSON
        )
        obj = framing.parse_strict_json(raw, max_bytes=framing.DEFAULT_MAX_METADATA_JSON)
    except (OSError, ValueError, TypeError, framing.FramingError) as exc:
        raise RestoreError("INTEGRITY") from exc
    if not _valid_journal(obj):
        raise RestoreError("INTEGRITY")
    return obj


def _write_journal_atomic(scratch_fd, scratch_dev, journal):
    try:
        st = os.stat(JOURNAL_TMP_FILENAME, dir_fd=scratch_fd, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                or st.st_dev != scratch_dev):
            raise RestoreError("INTEGRITY")
        os.unlink(JOURNAL_TMP_FILENAME, dir_fd=scratch_fd)
    data = framing.canonical_json(journal)
    if len(data) > framing.DEFAULT_MAX_METADATA_JSON:
        raise RestoreError("JOURNAL_SIZE_LIMIT")
    receiver._write_json_fd(scratch_fd, JOURNAL_TMP_FILENAME, data, None)
    os.replace(JOURNAL_TMP_FILENAME, MERGE_JOURNAL_FILENAME,
               src_dir_fd=scratch_fd, dst_dir_fd=scratch_fd)
    os.fsync(scratch_fd)


def _open_target_entry(name, flags, dir_fd):
    try:
        return os.open(name, flags, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise RestoreError("TARGET_INVALID_TYPE") from exc
        if exc.errno == errno.ENOENT:
            raise RestoreError("TARGET_CHANGED") from exc
        raise


def _hash_target_file(dir_fd, leaf, expected_size, target_dev, target_mount_id, guard, *,
                      sync_file=False):
    fd = _open_target_entry(leaf, receiver.READ, dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RestoreError("TARGET_INVALID_TYPE")
        if st.st_dev != target_dev or admission.fd_mount_id(fd) != target_mount_id:
            raise RestoreError("TARGET_NESTED_MOUNT")
        before = receiver.object_key(st)
        digest, count = hashlib.sha256(), 0
        while True:
            guard.charge(0)
            data = os.read(fd, receiver.CHUNK)
            if not data:
                break
            count += len(data)
            if count > expected_size:
                raise RestoreError("TARGET_CHANGED")
            digest.update(data)
        if count != expected_size or receiver.object_key(os.fstat(fd)) != before:
            raise RestoreError("TARGET_CHANGED")
        if sync_file:
            os.fsync(fd)
        return digest.hexdigest(), st
    finally:
        os.close(fd)


def _open_verified_subdir(cur, part, target_dev, target_mount, forbidden_key=None, expected_key=None):
    child = _open_target_entry(part, receiver.DIR, cur)
    try:
        cst = os.fstat(child)
        if expected_key is not None and (cst.st_dev, cst.st_ino) != expected_key:
            raise RestoreError("TARGET_CHANGED")
        if forbidden_key is not None and (cst.st_dev, cst.st_ino) == forbidden_key:
            raise RestoreError("TARGET_DEST_OVERLAP")
        if admission.fd_mount_id(child) != target_mount:
            raise RestoreError("TARGET_NESTED_MOUNT")
        _check_target_dir_stat(cst, target_dev)
        return child
    except BaseException:
        os.close(child)
        raise


def _conflict(item, reason, *, target_size=None, target_sha256=None, **extra):
    return {"path": item["path"], "reason": reason, "staged_size": item["size"],
            "staged_sha256": item["sha256"], "target_size": target_size,
            "target_sha256": target_sha256, **extra}


def _classify_target(target_guard, manifest, *, forbidden_key=None):
    target_dev = target_guard.dest_key[0]
    target_mount = target_guard._mount_id
    exact_matches, to_add, conflicts = [], [], []
    for item in manifest["files"]:
        target_guard.charge(0)
        path = item["path"]
        parts = path.split("/")
        cur = os.dup(target_guard._dest_fd)
        blocked = False
        try:
            for idx, part in enumerate(parts[:-1]):
                try:
                    st = os.stat(part, dir_fd=cur, follow_symlinks=False)
                except FileNotFoundError:
                    to_add.append({"path": path, "size": item["size"],
                                   "mtime_ns": item["mtime_ns"], "sha256": item["sha256"]})
                    blocked = True
                    break
                if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
                    raise RestoreError("TARGET_INVALID_TYPE")
                if st.st_dev != target_dev:
                    raise RestoreError("TARGET_NESTED_MOUNT")
                if stat.S_ISREG(st.st_mode):
                    conflicts.append(_conflict(item, "parent_type_mismatch",
                                               blocked_ancestor="/".join(parts[:idx + 1])))
                    blocked = True
                    break
                child = _open_verified_subdir(cur, part, target_dev, target_mount,
                                              forbidden_key, (st.st_dev, st.st_ino))
                os.close(cur)
                cur = child
            if blocked:
                continue
            leaf = parts[-1]
            try:
                st = os.stat(leaf, dir_fd=cur, follow_symlinks=False)
            except FileNotFoundError:
                to_add.append({"path": path, "size": item["size"],
                               "mtime_ns": item["mtime_ns"], "sha256": item["sha256"]})
                continue
            if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
                raise RestoreError("TARGET_INVALID_TYPE")
            if st.st_dev != target_dev:
                raise RestoreError("TARGET_NESTED_MOUNT")
            if stat.S_ISDIR(st.st_mode):
                conflicts.append(_conflict(item, "type_mismatch", target_type="dir"))
                continue
            if st.st_size != item["size"]:
                conflicts.append(_conflict(item, "size_mismatch", target_size=st.st_size))
                continue
            digest, fst = _hash_target_file(cur, leaf, item["size"], target_dev,
                                            target_mount, target_guard)
            if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
                raise RestoreError("TARGET_CHANGED")
            if digest == item["sha256"]:
                exact_matches.append({"path": path, "size": item["size"], "sha256": item["sha256"],
                                      "mtime_matches": fst.st_mtime_ns == item["mtime_ns"]})
            else:
                conflicts.append(_conflict(item, "sha256_mismatch", target_size=fst.st_size,
                                           target_sha256=digest))
        finally:
            os.close(cur)
    return exact_matches, to_add, conflicts


def _build_plan(verified, scratch_id, target_id, exact_matches, to_add, conflicts):
    files = verified["manifest"]["files"]
    summary = {
        "total_staged_files": len(files),
        "total_staged_bytes": sum(item["size"] for item in files),
        "exact_match_count": len(exact_matches),
        "exact_match_bytes": sum(item["size"] for item in exact_matches),
        "identical_mtime_differs_count": sum(1 for item in exact_matches
                                             if not item["mtime_matches"]),
        "to_add_count": len(to_add),
        "to_add_bytes": sum(item["size"] for item in to_add),
        "conflict_count": len(conflicts),
        "conflict_bytes": sum(item["staged_size"] for item in conflicts),
    }
    plan_doc = {
        "version": 1, "kind": "raw_camera_merge_plan",
        "run_id": verified["run_id"], "restore_id": verified["restore_id"],
        "manifest_sha256": verified["manifest_sha256"],
        "scratch_identity": scratch_id, "target_identity": target_id,
        "summary": summary, "exact_matches": exact_matches,
        "to_add": to_add, "conflicts": conflicts,
    }
    digest = hashlib.sha256(framing.canonical_json(plan_doc)).hexdigest()
    return summary, digest


class _TargetGuard:
    def __init__(self, target_root, **kwargs):
        self._guard = admission.DestinationGuard(target_root, lock=False,
                                                 require_private_root=False, **kwargs)

    def __enter__(self):
        try:
            target = self._guard.__enter__()
            _check_target_dir_stat(os.fstat(target._dest_fd), target.dest_key[0])
            return target
        except admission.AdmissionError as exc:
            code = "UNSAFE_TARGET" if exc.code == "UNSAFE_DESTINATION" else exc.code
            raise RestoreError(code) from exc
        except BaseException:
            self._guard.__exit__(None, None, None)
            raise

    def __exit__(self, *args):
        return self._guard.__exit__(*args)


def preview_merge(scratch_root, target_root, *, summary_only=False, deadline=None):
    check_no_overlap(scratch_root, target_root, error_code="SCRATCH_TARGET_OVERLAP")
    verified = verify_scratch_restore(scratch_root, check_hashes=True, deadline=deadline,
                                      allow_journal=True)
    try:
        with admission.DestinationGuard(scratch_root, lock=False, min_free_bytes=0,
                                        min_free_inodes=0, deadline=deadline,
                                        require_private_root=True) as scratch:
            if verified["scratch_key"] != scratch.dest_key:
                raise RestoreError("DESTINATION_CHANGED")
            with _TargetGuard(target_root, min_free_bytes=0, min_free_inodes=0,
                              deadline=deadline) as target:
                _check_not_source_dest(target.dest_root, target._dest_fd, verified["receipt"])
                check_no_nested_mounts(target.dest_root, target._mount_id,
                                       error_code="TARGET_NESTED_MOUNT")
                scratch_id = _root_identity(scratch.dest_root, scratch._dest_fd)
                target_id = _root_identity(target.dest_root, target._dest_fd)
                forbidden = tuple(verified["receipt"]["source_dest_key"])
                exact_matches, to_add, conflicts = _classify_target(target, verified["manifest"],
                                                                    forbidden_key=forbidden)
                summary, plan_sha256 = _build_plan(verified, scratch_id, target_id,
                                                   exact_matches, to_add, conflicts)
                journal = _read_journal(scratch._dest_fd)
                result = {
                    "ok": True, "dry_run": True,
                    "run_id": verified["run_id"], "restore_id": verified["restore_id"],
                    "manifest_sha256": verified["manifest_sha256"],
                    "plan_sha256": plan_sha256, "can_apply": len(conflicts) == 0,
                    "summary": summary, "conflicts": conflicts,
                    "journal_status": journal["status"] if journal else None,
                    "journal_plan_sha256": journal["plan_sha256"] if journal else None,
                    "hashes_verified": True,
                }
                if not summary_only:
                    result["exact_matches"] = exact_matches
                    result["to_add"] = to_add
                return result
    except RestoreError:
        raise
    except (admission.AdmissionError, receiver.ReceiverError, framing.FramingError) as exc:
        raise RestoreError(exc.code) from exc
    except (OSError, ValueError, TypeError) as exc:
        raise RestoreError("INVALID_INPUT") from exc


def _temp_name(merge_id, relpath):
    tag = hashlib.sha256(relpath.encode("utf-8")).hexdigest()[:16]
    return f".c14-merge-tmp-{merge_id}-{tag}.tmp"


def _rename_noreplace_at(dir_fd, old_name, new_name, expected_obj_key):
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(dir_fd, os.fsencode(old_name), dir_fd, os.fsencode(new_name), 1)
    except AttributeError as exc:
        raise RestoreError("PUBLICATION_FAILED") from exc
    if rc:
        code = "MERGE_CONFLICT_RACE" if ctypes.get_errno() == errno.EEXIST else "PUBLICATION_FAILED"
        raise RestoreError(code)
    os.fsync(dir_fd)
    new_st = os.stat(new_name, dir_fd=dir_fd, follow_symlinks=False)
    if receiver.object_key(new_st)[:-1] != expected_obj_key[:-1]:
        raise RestoreError("PUBLICATION_FAILED")


def _walk_target_dirs(target_guard, parts, *, create=False, dirty=None, forbidden_key=None):
    target_dev, target_mount = target_guard.dest_key[0], target_guard._mount_id
    cur = os.dup(target_guard._dest_fd)
    prefix = ""
    try:
        for part in parts:
            prefix = f"{prefix}/{part}" if prefix else part
            if create:
                try:
                    os.stat(part, dir_fd=cur, follow_symlinks=False)
                except FileNotFoundError:
                    target_guard.charge(4096)
                    try:
                        os.mkdir(part, 0o700, dir_fd=cur)
                        os.fsync(cur)
                    except FileExistsError:
                        pass
            child = _open_verified_subdir(cur, part, target_dev, target_mount, forbidden_key)
            os.close(cur)
            cur = child
            if dirty is not None:
                dirty.add(prefix)
        return cur
    except BaseException:
        os.close(cur)
        raise


def _ensure_target_dirs(target_guard, relpath, dirty, *, forbidden_key=None):
    return _walk_target_dirs(target_guard, relpath.split("/")[:-1], create=True, dirty=dirty,
                             forbidden_key=forbidden_key)


def _open_target_dir(target_guard, prefix, *, forbidden_key=None):
    return _walk_target_dirs(target_guard, prefix.split("/"), forbidden_key=forbidden_key)


def _encode_plan_states(manifest, exact_matches):
    exact_map = {item["path"]: item["mtime_matches"] for item in exact_matches}
    return "".join("0" if item["path"] not in exact_map
                   else ("1" if exact_map[item["path"]] else "2")
                   for item in manifest["files"])


def _reconstruct_plan_from_journal(verified, scratch_id, target_id, journal):
    files = verified["manifest"]["files"]
    states = journal["plan_states"]
    if len(states) != len(files):
        raise RestoreError("INTEGRITY")
    exact_matches, to_add = [], []
    for code, item in zip(states, files):
        if code == "0":
            to_add.append({"path": item["path"], "size": item["size"],
                           "mtime_ns": item["mtime_ns"], "sha256": item["sha256"]})
        else:
            exact_matches.append({"path": item["path"], "size": item["size"],
                                  "sha256": item["sha256"], "mtime_matches": code == "1"})
    _, recomputed = _build_plan(verified, scratch_id, target_id, exact_matches, to_add, [])
    if recomputed != journal["plan_sha256"]:
        raise RestoreError("INTEGRITY")
    return exact_matches, to_add


def _fsync_target_ancestors(target_guard, relpath, *, forbidden_key=None, synced_dirs=None):
    parts = relpath.split("/")[:-1]
    for depth in range(len(parts), 0, -1):
        prefix = "/".join(parts[:depth])
        if synced_dirs is not None and prefix in synced_dirs:
            continue
        dfd = _open_target_dir(target_guard, prefix, forbidden_key=forbidden_key)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
        if synced_dirs is not None:
            synced_dirs.add(prefix)
    if synced_dirs is None or "" not in synced_dirs:
        os.fsync(target_guard._dest_fd)
        if synced_dirs is not None:
            synced_dirs.add("")


def _scratch_inode_key(frames_fd, scratch_mount, item):
    path = item["path"]
    parent = receiver._dirs(frames_fd, path, mount=scratch_mount)
    try:
        fd = os.open(path.rsplit("/", 1)[-1], receiver.READ, dir_fd=parent)
        try:
            st = receiver._file_stat(fd, item)
            if admission.fd_mount_id(fd) != scratch_mount or st.st_nlink != 1:
                raise RestoreError("INTEGRITY")
            return (st.st_dev, st.st_ino)
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def _verify_merged_target_file(target_guard, frames_fd, scratch_mount, item, *,
                               forbidden_key=None, sync_durable=False, failure_code="TARGET_DRIFT"):
    path = item["path"]
    prefix, leaf = path.rsplit("/", 1)
    scratch_key = _scratch_inode_key(frames_fd, scratch_mount, item)
    dd_fd = None
    try:
        dd_fd = _open_target_dir(target_guard, prefix, forbidden_key=forbidden_key)
        digest, st = _hash_target_file(dd_fd, leaf, item["size"], target_guard.dest_key[0],
                                       target_guard._mount_id, target_guard, sync_file=sync_durable)
        if (digest != item["sha256"] or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_mtime_ns != item["mtime_ns"]
                or st.st_nlink != 1 or (st.st_dev, st.st_ino) == scratch_key):
            raise RestoreError(failure_code)
    except RestoreError as exc:
        if exc.code == "TARGET_CHANGED":
            raise RestoreError(failure_code) from exc
        raise
    finally:
        if dd_fd is not None:
            os.close(dd_fd)
    if sync_durable:
        _fsync_target_ancestors(target_guard, path, forbidden_key=forbidden_key)


def _copy_one_file(scratch_frames_fd, scratch_mount, target_guard, item, merge_id, *,
                   forbidden_key=None):
    path = item["path"]
    leaf = path.rsplit("/", 1)[-1]
    target_dev = target_guard.dest_key[0]
    target_mount = target_guard._mount_id
    tmp_name = _temp_name(merge_id, path)
    dd_fd = _ensure_target_dirs(target_guard, path, set(), forbidden_key=forbidden_key)
    src_parent = src_fd = tmp_fd = None
    tmp_ident = None
    published = False
    try:
        target_guard.charge(item["size"] + 4096)
        src_parent = receiver._dirs(scratch_frames_fd, path, mount=scratch_mount)
        src_fd = os.open(leaf, receiver.READ, dir_fd=src_parent)
        src_before = receiver._file_stat(src_fd, item)
        if admission.fd_mount_id(src_fd) != scratch_mount or src_before.st_nlink != 1:
            raise RestoreError("INTEGRITY")
        try:
            tmp_fd = os.open(tmp_name, receiver.CREATE, 0o600, dir_fd=dd_fd)
        except FileExistsError as exc:
            raise RestoreError("TARGET_TEMP_CONFLICT") from exc
        t0 = os.fstat(tmp_fd)
        tmp_ident = (t0.st_dev, t0.st_ino)
        if admission.fd_mount_id(tmp_fd) != target_mount:
            raise RestoreError("TARGET_NESTED_MOUNT")
        digest, count = hashlib.sha256(), 0
        while True:
            target_guard.charge(0)
            data = os.read(src_fd, receiver.CHUNK)
            if not data:
                break
            count += len(data)
            if count > item["size"]:
                raise RestoreError("INTEGRITY")
            digest.update(data)
            receiver._write_all(tmp_fd, data)
        if (count != item["size"] or digest.hexdigest() != item["sha256"]
                or receiver.object_key(os.fstat(src_fd)) != receiver.object_key(src_before)):
            raise RestoreError("INTEGRITY")
        os.utime(tmp_fd, ns=(item["mtime_ns"], item["mtime_ns"]))
        os.fsync(tmp_fd)
        tmp_st = receiver._file_stat(tmp_fd, item)
        if (tmp_st.st_nlink != 1
                or (tmp_st.st_dev, tmp_st.st_ino) == (src_before.st_dev, src_before.st_ino)):
            raise RestoreError("INTEGRITY")
        tmp_key = receiver.object_key(tmp_st)
        os.close(tmp_fd)
        tmp_fd = None
        _rename_noreplace_at(dd_fd, tmp_name, leaf, tmp_key)
        published = True
        rb_digest, rb_st = _hash_target_file(dd_fd, leaf, item["size"], target_dev,
                                             target_mount, target_guard)
        if (rb_digest != item["sha256"] or rb_st.st_mtime_ns != item["mtime_ns"]
                or rb_st.st_nlink != 1
                or (rb_st.st_dev, rb_st.st_ino) == (src_before.st_dev, src_before.st_ino)):
            raise RestoreError("INTEGRITY")
    except BaseException:
        if tmp_fd is not None:
            os.close(tmp_fd)
            tmp_fd = None
        if tmp_ident is not None and not published:
            try:
                cur = os.stat(tmp_name, dir_fd=dd_fd, follow_symlinks=False)
                if (cur.st_dev, cur.st_ino) == tmp_ident and cur.st_nlink == 1:
                    os.unlink(tmp_name, dir_fd=dd_fd)
                    os.fsync(dd_fd)
            except OSError:
                pass
        raise
    finally:
        for fd in (tmp_fd, src_fd, src_parent, dd_fd):
            if fd is not None:
                os.close(fd)


def _check_capacity(target, items, max_allocated_bytes):
    if not items:
        return
    total_bytes = sum(item["size"] for item in items)
    dirs = {"/".join(item["path"].split("/")[:n]) for item in items for n in (1, 2, 3)}
    inodes = len(items) + len(dirs) + 2
    target.check_quota()
    target.check_space(total_bytes + inodes * 4096, additional_inodes=inodes)
    if max_allocated_bytes is not None and total_bytes > max_allocated_bytes:
        raise RestoreError("ALLOCATION_CAP")


def _classify_error(exc):
    code = getattr(exc, "code", None)
    if isinstance(code, str) and _CODE_RE.fullmatch(code):
        return code
    if isinstance(exc, OSError):
        if exc.errno in (errno.ENOSPC, errno.EDQUOT):
            return "INSUFFICIENT_SPACE"
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            return "TARGET_INVALID_TYPE"
        return "WRITE_FAILED"
    return "OPERATION_FAILED"


def apply_merge(scratch_root, target_root, *, confirm_plan,
                min_free_bytes=admission.DEFAULT_MIN_FREE_BYTES,
                min_free_inodes=admission.DEFAULT_MIN_FREE_INODES, max_allocated_bytes=None,
                deadline=None, mount_witness=None, check_quota=False, allow_unknown_quota=False):
    if confirm_plan is None or confirm_plan == "":
        raise RestoreError("CONFIRMATION_REQUIRED")
    if not isinstance(confirm_plan, str) or not admission.SHA256_RE.fullmatch(confirm_plan):
        raise RestoreError("INVALID_CONFIRMATION")
    check_no_overlap(scratch_root, target_root, error_code="SCRATCH_TARGET_OVERLAP")
    try:
        with admission.DestinationGuard(scratch_root, lock=False, min_free_bytes=0,
                                        min_free_inodes=0, deadline=deadline,
                                        require_private_root=True) as scratch:
            check_no_nested_mounts(scratch.dest_root, scratch._mount_id,
                                   error_code="SCRATCH_NESTED_MOUNT")
            scratch_lock = acquire_scratch_lock(scratch._dest_fd, create=False,
                                                expected_mount_id=scratch._mount_id)
            try:
                with _TargetGuard(
                        target_root, min_free_bytes=min_free_bytes,
                        min_free_inodes=min_free_inodes, max_allocated_bytes=max_allocated_bytes,
                        deadline=deadline, mount_witness=mount_witness, check_quota=check_quota,
                        allow_unknown_quota=allow_unknown_quota) as target:
                    try:
                        fcntl.flock(target._dest_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError as exc:
                        raise RestoreError("TARGET_BUSY") from exc
                    return _apply_locked(scratch, target, confirm_plan, max_allocated_bytes,
                                         deadline)
            finally:
                os.close(scratch_lock)
    except RestoreError:
        raise
    except (admission.AdmissionError, receiver.ReceiverError, framing.FramingError) as exc:
        raise RestoreError(exc.code) from exc
    except OSError as exc:
        code = "INSUFFICIENT_SPACE" if exc.errno in (errno.ENOSPC, errno.EDQUOT) else "WRITE_FAILED"
        raise RestoreError(code) from exc
    except (ValueError, TypeError) as exc:
        raise RestoreError("INVALID_INPUT") from exc


def _merge_result(journal, verified, confirm_plan, *, resumed, already_completed,
                  copied_files, copied_bytes, skipped_exact_count):
    return {
        "ok": True, "merge_id": journal["merge_id"], "run_id": verified["run_id"],
        "restore_id": verified["restore_id"], "plan_sha256": confirm_plan,
        "resumed": resumed, "already_completed": already_completed,
        "copied_files": copied_files, "copied_bytes": copied_bytes,
        "skipped_exact_matches": skipped_exact_count,
        "total_target_verified_files": len(verified["manifest"]["files"]),
        "conflict_count": 0, "overwritten_files": 0, "hashes_verified": True,
    }


def _apply_locked(scratch, target, confirm_plan, max_allocated_bytes, deadline):
    verified = verify_scratch_restore(scratch.dest_root, check_hashes=True, deadline=deadline,
                                      allow_journal=True)
    if verified["scratch_key"] != scratch.dest_key:
        raise RestoreError("DESTINATION_CHANGED")
    _check_not_source_dest(target.dest_root, target._dest_fd, verified["receipt"])
    check_no_nested_mounts(target.dest_root, target._mount_id, error_code="TARGET_NESTED_MOUNT")
    scratch_id = _root_identity(scratch.dest_root, scratch._dest_fd)
    target_id = _root_identity(target.dest_root, target._dest_fd)
    manifest = verified["manifest"]
    forbidden = tuple(verified["receipt"]["source_dest_key"])
    journal = _read_journal(scratch._dest_fd)
    if journal is not None:
        if (journal["run_id"] != verified["run_id"]
                or journal["restore_id"] != verified["restore_id"]
                or journal["manifest_sha256"] != verified["manifest_sha256"]
                or journal["scratch_identity"] != scratch_id
                or (journal["status"] == "completed"
                    and ("0" in journal["completed_mask"] or journal["last_error"] is not None))):
            raise RestoreError("INTEGRITY")
        if journal["target_identity"] != target_id:
            raise RestoreError("TARGET_MISMATCH")
        if journal["plan_sha256"] != confirm_plan:
            raise RestoreError("PLAN_MISMATCH")
        planned_exact_items, planned_add_items = _reconstruct_plan_from_journal(
            verified, scratch_id, target_id, journal
        )
    exact_matches, to_add, conflicts = _classify_target(target, manifest, forbidden_key=forbidden)
    exact_set = {item["path"] for item in exact_matches}
    conflict_set = {item["path"] for item in conflicts}
    point_fd = receiver._subdir(scratch._dest_fd, verified["point_name"], scratch._mount_id)
    frames_fd = None
    try:
        frames_fd = receiver._subdir(point_fd, "frames", scratch._mount_id)
        if journal is None:
            _, plan_sha256 = _build_plan(verified, scratch_id, target_id, exact_matches, to_add,
                                         conflicts)
            if plan_sha256 != confirm_plan:
                raise RestoreError("PLAN_MISMATCH")
            if conflicts:
                raise RestoreError("MERGE_CONFLICTS")
            _check_capacity(target, to_add, max_allocated_bytes)
            now = time.time_ns()
            plan_states = _encode_plan_states(manifest, exact_matches)
            mask = ["0"] * len(to_add)
            journal = {
                "version": 1, "merge_id": secrets.token_hex(16), "status": "in_progress",
                "run_id": verified["run_id"], "restore_id": verified["restore_id"],
                "manifest_sha256": verified["manifest_sha256"], "plan_sha256": plan_sha256,
                "scratch_identity": scratch_id, "target_identity": target_id,
                "plan_states": plan_states, "completed_mask": "".join(mask),
                "last_error": None, "started_ns": now, "updated_ns": now,
            }
            _write_journal_atomic(scratch._dest_fd, scratch.dest_key[0], journal)
            resumed = False
            skipped_exact_count = len(exact_matches)
            pending = list(enumerate(to_add))
        else:
            planned_exact_set = {item["path"] for item in planned_exact_items}
            skipped_exact_count = len(planned_exact_items)
            if journal["status"] == "completed":
                if not planned_exact_set <= exact_set:
                    raise RestoreError("TARGET_DRIFT")
                for item in planned_add_items:
                    _verify_merged_target_file(target, frames_fd, scratch._mount_id, item,
                                               forbidden_key=forbidden, sync_durable=False,
                                               failure_code="TARGET_DRIFT")
                return _merge_result(journal, verified, confirm_plan, resumed=False,
                                     already_completed=True, copied_files=0, copied_bytes=0,
                                     skipped_exact_count=skipped_exact_count)
            if not planned_exact_set <= exact_set:
                raise RestoreError("TARGET_DRIFT")
            mask = list(journal["completed_mask"])
            pending = []
            for idx, item in enumerate(planned_add_items):
                path = item["path"]
                if mask[idx] == "1":
                    _verify_merged_target_file(target, frames_fd, scratch._mount_id, item,
                                               forbidden_key=forbidden, sync_durable=False,
                                               failure_code="TARGET_DRIFT")
                elif path in conflict_set:
                    raise RestoreError("MERGE_CONFLICTS")
                elif path in exact_set:
                    _verify_merged_target_file(target, frames_fd, scratch._mount_id, item,
                                               forbidden_key=forbidden, sync_durable=True,
                                               failure_code="MERGE_CONFLICTS")
                    mask[idx] = "1"
                else:
                    pending.append((idx, item))
            _check_capacity(target, [item for _, item in pending], max_allocated_bytes)
            journal["status"] = "in_progress"
            journal["completed_mask"] = "".join(mask)
            journal["last_error"] = None
            journal["updated_ns"] = time.time_ns()
            _write_journal_atomic(scratch._dest_fd, scratch.dest_key[0], journal)
            resumed = True
        copied_files = copied_bytes = 0
        synced_dirs = set()
        try:
            for idx, item in pending:
                _copy_one_file(frames_fd, scratch._mount_id, target, item, journal["merge_id"],
                               forbidden_key=forbidden)
                _fsync_target_ancestors(target, item["path"], forbidden_key=forbidden,
                                        synced_dirs=synced_dirs)
                mask[idx] = "1"
                copied_files += 1
                copied_bytes += item["size"]
                journal["completed_mask"] = "".join(mask)
                journal["updated_ns"] = time.time_ns()
                _write_journal_atomic(scratch._dest_fd, scratch.dest_key[0], journal)
            os.fsync(target._dest_fd)
            scratch.revalidate()
            target.revalidate()
            journal["status"] = "completed"
            journal["last_error"] = None
            journal["updated_ns"] = time.time_ns()
            _write_journal_atomic(scratch._dest_fd, scratch.dest_key[0], journal)
            return _merge_result(journal, verified, confirm_plan, resumed=resumed,
                                 already_completed=False, copied_files=copied_files,
                                 copied_bytes=copied_bytes,
                                 skipped_exact_count=skipped_exact_count)
        except BaseException as exc:
            code = _classify_error(exc)
            journal["status"] = "interrupted"
            journal["completed_mask"] = "".join(mask)
            journal["last_error"] = code
            journal["updated_ns"] = time.time_ns()
            try:
                _write_journal_atomic(scratch._dest_fd, scratch.dest_key[0], journal)
            except Exception:
                pass
            if isinstance(exc, RestoreError):
                raise
            raise RestoreError(code) from exc
    finally:
        for fd in (frames_fd, point_fd):
            if fd is not None:
                os.close(fd)
