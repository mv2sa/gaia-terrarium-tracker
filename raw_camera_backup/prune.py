"""Explicit, dry-run-default, crash-safe pruning for verified raw camera backup points."""

import datetime
import errno
import fcntl
import hashlib
import os
import re
import stat
import time

from . import admission, framing, receiver

PRUNE_JOURNAL_FILENAME = ".c15-prune-journal.json"
PRUNE_JOURNAL_TMP = ".c15-prune-journal.json.tmp"
PINS_FILENAME = ".retention-pins.json"
RETIRING_POINT_PREFIX = "retiring-point-"
RETIRING_RECEIPT_PREFIX = "retiring-receipt-"
_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_ISO_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$")
_RETIRING_RE = re.compile(r"(?:retiring-point-([0-9a-f]{32})|retiring-receipt-([0-9a-f]{32})\.json)")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_CREATE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
MAX_PINS = 512
MAX_POINTS = 500
MAX_KEEP_LAST = 10000
MAX_KEEP_DAYS = 36500
MAX_DEPTH = 16
MAX_ENTRIES = 200000
MAX_MERGE_JOURNAL_BYTES = 16 * 1024 * 1024


class PruneError(Exception):
    def __init__(self, code, *, partial_result=None):
        self.code = code
        self.partial_result = partial_result
        super().__init__(code)


def _map_os_error(exc, default_code="PRUNE_IO_FAILED"):
    err = getattr(exc, "errno", None)
    if err == errno.ENOSPC:
        return "DISK_FULL"
    if err == errno.ELOOP:
        return "UNSAFE_ENTRY"
    return default_code


def parse_canonical_iso_ms(value):
    if not isinstance(value, str):
        raise PruneError("INVALID_POLICY")
    match = _ISO_RE.fullmatch(value)
    if not match:
        raise PruneError("INVALID_POLICY")
    year, month, day, hour, minute, second, milli = map(int, match.groups())
    try:
        dt = datetime.datetime(year, month, day, hour, minute, second, milli * 1000,
                               tzinfo=datetime.timezone.utc)
    except ValueError as exc:
        raise PruneError("INVALID_POLICY") from exc
    if dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{milli:03d}Z" != value:
        raise PruneError("INVALID_POLICY")
    ms = int(dt.timestamp() * 1000)
    if ms < 0:
        raise PruneError("INVALID_POLICY")
    return ms


def _validate_id_list(values, code="INVALID_ARGUMENT"):
    if not values:
        return []
    result, seen = [], set()
    for item in values:
        if not isinstance(item, str) or not _ID_RE.fullmatch(item) or item in seen:
            raise PruneError(code)
        seen.add(item)
        result.append(item)
    if len(result) > MAX_PINS:
        raise PruneError(code)
    return result


def validate_prune_policy(*, keep_last=None, keep_days=None, older_than=None, now_ms):
    if type(now_ms) is not int or now_ms < 0:
        raise PruneError("INVALID_ARGUMENT")
    if keep_last is None and keep_days is None and older_than is None:
        raise PruneError("INVALID_POLICY")
    if keep_days is not None and older_than is not None:
        raise PruneError("INVALID_POLICY")
    if keep_last is not None and (type(keep_last) is not int or not 1 <= keep_last <= MAX_KEEP_LAST):
        raise PruneError("INVALID_POLICY")
    if keep_days is not None and (type(keep_days) is not int or not 1 <= keep_days <= MAX_KEEP_DAYS):
        raise PruneError("INVALID_POLICY")
    cutoff_ms, cutoff_iso = None, None
    if keep_days is not None:
        cutoff_ms = now_ms - keep_days * 86400000
        if cutoff_ms < 0:
            raise PruneError("INVALID_POLICY")
        dt = datetime.datetime.fromtimestamp(cutoff_ms / 1000, tz=datetime.timezone.utc)
        cutoff_iso = dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{cutoff_ms % 1000:03d}Z"
    elif older_than is not None:
        cutoff_ms = parse_canonical_iso_ms(older_than)
        if cutoff_ms > now_ms:
            raise PruneError("INVALID_POLICY")
        cutoff_iso = older_than
    return {
        "keep_last": keep_last, "keep_days": keep_days, "older_than_iso": older_than,
        "resolved_cutoff_iso": cutoff_iso, "resolved_cutoff_ms": cutoff_ms,
    }


def _read_private_file(dir_fd, filename, max_bytes, *, allow_readonly_mode=False):
    fd = os.open(filename, _FILE_FLAGS, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        mode_ok = (stat.S_IMODE(st.st_mode) & 0o077) == 0 if allow_readonly_mode else (
            stat.S_IMODE(st.st_mode) == 0o600
        )
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or not mode_ok or st.st_nlink != 1 or st.st_size > max_bytes):
            raise ValueError("unsafe file")
        chunks, total = [], 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError("oversized file")
            chunks.append(chunk)
        return b"".join(chunks), st
    finally:
        os.close(fd)


def _read_pins(dest_fd):
    try:
        raw, _ = _read_private_file(dest_fd, PINS_FILENAME, 65536, allow_readonly_mode=True)
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as exc:
        raise PruneError("PINS_UNREADABLE") from exc
    try:
        parsed = framing.parse_strict_json(raw)
    except framing.FramingError as exc:
        raise PruneError("PINS_UNREADABLE") from exc
    if (not isinstance(parsed, dict) or set(parsed) != {"version", "pinned_point_ids"}
            or type(parsed["version"]) is not int or parsed["version"] != 1
            or not isinstance(parsed["pinned_point_ids"], list)
            or len(parsed["pinned_point_ids"]) > MAX_PINS):
        raise PruneError("PINS_UNREADABLE")
    ids = parsed["pinned_point_ids"]
    if any(not isinstance(item, str) or not _ID_RE.fullmatch(item) for item in ids):
        raise PruneError("PINS_UNREADABLE")
    if len(set(ids)) != len(ids):
        raise PruneError("PINS_UNREADABLE")
    return list(ids)


def _open_private_dir_path(path_str):
    if (not isinstance(path_str, str) or not os.path.isabs(path_str)
            or os.path.normpath(path_str) != path_str):
        raise PruneError("INVALID_ARGUMENT")
    fd = os.open("/", _DIR_FLAGS)
    try:
        parts = path_str.strip("/").split("/") if path_str != "/" else []
        cursor = ""
        for idx, part in enumerate(parts):
            cursor = cursor + "/" + part
            new_fd = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = new_fd
            st = os.fstat(fd)
            is_target = idx == len(parts) - 1
            if is_target:
                safe = st.st_uid == os.geteuid() and (stat.S_IMODE(st.st_mode) & 0o077) == 0
            else:
                sticky = st.st_uid == 0 and bool(st.st_mode & stat.S_ISVTX)
                safe = st.st_uid in (0, os.geteuid()) and (not (st.st_mode & 0o022) or sticky)
            if not safe or os.path.realpath(f"/proc/self/fd/{fd}") != cursor:
                raise PruneError("ACTIVE_RESTORE_LOCK")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _verify_one_scratch(scratch_path, *, hold_locks=False):
    try:
        dir_fd = _open_private_dir_path(scratch_path)
    except FileNotFoundError:
        return None
    except PruneError:
        raise
    except OSError as exc:
        raise PruneError("ACTIVE_RESTORE_LOCK") from exc
    lock_fd = None
    try:
        dir_stat = os.fstat(dir_fd)
        entries = os.listdir(dir_fd)
        if not entries:
            return None
        if any(name == ".c14-journal.tmp" or name.startswith("pending-restore-") for name in entries):
            raise PruneError("ACTIVE_RESTORE_LOCK")
        try:
            lock_fd = os.open(".c14-restore.lock", _FILE_FLAGS, dir_fd=dir_fd)
            lock_stat = os.fstat(lock_fd)
            if (not stat.S_ISREG(lock_stat.st_mode) or lock_stat.st_uid != os.geteuid()
                    or (stat.S_IMODE(lock_stat.st_mode) & 0o077) != 0
                    or lock_stat.st_nlink != 1 or lock_stat.st_dev != dir_stat.st_dev):
                raise PruneError("ACTIVE_RESTORE_LOCK")
        except FileNotFoundError:
            lock_stat = None
        try:
            receipt_raw, receipt_stat = _read_private_file(
                dir_fd, "restore-receipt.json", 65536, allow_readonly_mode=True)
            receipt = framing.parse_strict_json(receipt_raw)
            journal_raw, journal_stat = _read_private_file(
                dir_fd, "merge-journal.json", MAX_MERGE_JOURNAL_BYTES, allow_readonly_mode=True)
            journal = framing.parse_strict_json(journal_raw)
        except (OSError, ValueError, framing.FramingError) as exc:
            raise PruneError("ACTIVE_RESTORE_LOCK") from exc
        if (not isinstance(receipt, dict) or not isinstance(receipt.get("run_id"), str)
                or not isinstance(receipt.get("manifest_sha256"), str)
                or not admission.SHA256_RE.fullmatch(receipt["manifest_sha256"])
                or not isinstance(journal, dict) or journal.get("status") != "completed"
                or (journal.get("run_id") is not None and journal.get("run_id") != receipt["run_id"])
                or (journal.get("manifest_sha256") is not None
                    and journal.get("manifest_sha256") != receipt["manifest_sha256"])
                or (journal.get("completed_mask") is not None
                    and (not isinstance(journal["completed_mask"], str)
                         or not re.fullmatch(r"1*", journal["completed_mask"])))
                or journal.get("last_error") is not None):
            raise PruneError("ACTIVE_RESTORE_LOCK")
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise PruneError("ACTIVE_RESTORE_LOCK") from exc
            for fname, before_st in ((".c14-restore.lock", lock_stat),
                                     ("restore-receipt.json", receipt_stat),
                                     ("merge-journal.json", journal_stat)):
                after_st = os.stat(fname, dir_fd=dir_fd, follow_symlinks=False)
                if receiver.object_key(after_st) != receiver.object_key(before_st):
                    raise PruneError("ACTIVE_RESTORE_LOCK")
            if hold_locks:
                held = lock_fd
                lock_fd = None
                return held
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        else:
            try:
                os.stat(".c14-restore.lock", dir_fd=dir_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise PruneError("ACTIVE_RESTORE_LOCK")
        return None
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        os.close(dir_fd)


class HoldCameraScratchLocks:
    """Verify C14 camera scratch directories and hold shared flocks across destructive prune."""

    def __init__(self, scratch_dirs, *, hold_locks=False):
        self.scratch_dirs = list(scratch_dirs or ())
        self.hold_locks = bool(hold_locks)
        self._held_fds = []
        self._dir_fds = []

    def __enter__(self):
        try:
            for scratch_path in self.scratch_dirs:
                try:
                    dfd = _open_private_dir_path(scratch_path)
                except FileNotFoundError:
                    dfd = None
                if dfd is not None:
                    self._dir_fds.append(dfd)
                    if self.hold_locks:
                        try:
                            fcntl.flock(dfd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                        except BlockingIOError as exc:
                            raise PruneError("ACTIVE_RESTORE_LOCK") from exc
                fd = _verify_one_scratch(scratch_path, hold_locks=self.hold_locks)
                if fd is not None:
                    self._held_fds.append(fd)
            return self
        except BaseException:
            self.close()
            raise

    def reverify(self):
        for scratch_path in self.scratch_dirs:
            _verify_one_scratch(scratch_path, hold_locks=False)

    def close(self):
        for bucket in (self._held_fds, self._dir_fds):
            while bucket:
                fd = bucket.pop()
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                os.close(fd)

    def __exit__(self, *args):
        self.close()


def compute_plan_sha256(protected_points, candidate_points):
    payload = {
        "version": 1,
        "protected": sorted(
            [{"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"]} for p in protected_points],
            key=lambda item: item["run_id"],
        ),
        "candidates": sorted(
            [{"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"]} for p in candidate_points],
            key=lambda item: item["run_id"],
        ),
    }
    return hashlib.sha256(framing.canonical_json(payload)).hexdigest()


def _matches_set(point, id_set):
    return point["run_id"] in id_set or point["manifest_sha256"] in id_set


def _plan_points(verified_points, *, explicit_points=None, policy=None,
                 pinned_ids=(), active_anchors=()):
    ordered = sorted(
        verified_points,
        key=lambda item: (item["published_seq"], item["published_ns"],
                          item["inventory_ns"], item["run_id"]),
        reverse=True,
    )
    pinned, anchors = set(pinned_ids), set(active_anchors)
    explicit_set = set(explicit_points) if explicit_points is not None else None
    if explicit_set is not None and not explicit_set.issubset({p["run_id"] for p in ordered}):
        raise PruneError("BASE_POINT_NOT_FOUND")
    protected, candidates = [], []
    for idx, point in enumerate(ordered):
        reasons = []
        if idx == 0:
            reasons.append("latest_verified")
        if _matches_set(point, pinned):
            reasons.append("pinned")
        if _matches_set(point, anchors):
            reasons.append("active_restore_anchor")
        if explicit_set is not None:
            if point["run_id"] in explicit_set:
                if reasons:
                    raise PruneError("PROTECTED_POINT_REFUSED")
                candidates.append(dict(point, reason="explicit_selection"))
            else:
                protected.append(dict(point, protection_reasons=reasons or ["not_selected"]))
        else:
            if policy["keep_last"] is not None and idx < policy["keep_last"]:
                reasons.append("within_keep_count")
            point_ms = point["inventory_ns"] // 1_000_000
            if policy["resolved_cutoff_ms"] is not None and point_ms >= policy["resolved_cutoff_ms"]:
                reasons.append("within_cutoff")
            if reasons:
                protected.append(dict(point, protection_reasons=reasons))
            else:
                reason = ("exceeds_keep_count_and_older_than_cutoff"
                          if policy["keep_last"] is not None and policy["resolved_cutoff_ms"] is not None
                          else "exceeds_keep_count" if policy["keep_last"] is not None
                          else "older_than_cutoff")
                candidates.append(dict(point, reason=reason))
    return protected, candidates


def _validate_point_tree_and_collect_inodes(dest_fd, point, dest_dev, mount_id, inode_sizes):
    """Verify exact manifest tree membership (zero unmanifested entries) and return pinned identities."""
    keys = set()
    budget = [0]
    pfd = os.open(point["point_name"], _DIR_FLAGS, dir_fd=dest_fd)
    frames_fd = None
    try:
        pst = os.fstat(pfd)
        if (pst.st_uid != os.geteuid() or pst.st_dev != dest_dev
                or stat.S_IMODE(pst.st_mode) != 0o700 or admission.fd_mount_id(pfd) != mount_id):
            raise PruneError("INTEGRITY")
        point_obj_key = receiver.object_key(pst)
        expected_top = {"expected.json", "frames"} | ({"source-index.json"} if point["has_source_index"] else set())
        if set(os.listdir(pfd)) != expected_top:
            raise PruneError("INTEGRITY")
        raw_expected, est = _read_private_file(pfd, "expected.json", framing.DEFAULT_MAX_METADATA_JSON)
        if hashlib.sha256(raw_expected).hexdigest() != point["manifest_sha256"]:
            raise PruneError("INTEGRITY")
        manifest = framing.parse_strict_json(raw_expected)
        expected_map = receiver._manifest(manifest, point["run_id"])
        ekey = (est.st_dev, est.st_ino)
        keys.add(ekey)
        inode_sizes[ekey] = est.st_size
        if point["has_source_index"]:
            raw_idx, ist = _read_private_file(pfd, "source-index.json", framing.DEFAULT_MAX_METADATA_JSON)
            if hashlib.sha256(raw_idx).hexdigest() != point["source_index_sha256"]:
                raise PruneError("INTEGRITY")
            receiver._index(framing.parse_strict_json(raw_idx), manifest)
            ikey = (ist.st_dev, ist.st_ino)
            keys.add(ikey)
            inode_sizes[ikey] = ist.st_size
        expected_dirs = {"/".join(rel.split("/")[:d]) for rel in expected_map for d in (1, 2, 3)}
        frames_fd = os.open("frames", _DIR_FLAGS, dir_fd=pfd)
        fst = os.fstat(frames_fd)
        if (fst.st_uid != os.geteuid() or fst.st_dev != dest_dev
                or stat.S_IMODE(fst.st_mode) != 0o700 or admission.fd_mount_id(frames_fd) != mount_id):
            raise PruneError("INTEGRITY")
        found = set()

        def walk(dir_fd, prefix="", depth=1):
            if depth > MAX_DEPTH:
                raise PruneError("INVENTORY_BUDGET_EXCEEDED")
            for leaf in os.listdir(dir_fd):
                budget[0] += 1
                if budget[0] > MAX_ENTRIES:
                    raise PruneError("INVENTORY_BUDGET_EXCEEDED")
                rel = f"{prefix}/{leaf}" if prefix else leaf
                st = os.stat(leaf, dir_fd=dir_fd, follow_symlinks=False)
                if st.st_uid != os.geteuid() or st.st_dev != dest_dev:
                    raise PruneError("UNSAFE_ENTRY")
                if stat.S_ISDIR(st.st_mode):
                    if rel not in expected_dirs or stat.S_IMODE(st.st_mode) != 0o700:
                        raise PruneError("INTEGRITY")
                    child = os.open(leaf, _DIR_FLAGS, dir_fd=dir_fd)
                    try:
                        if admission.fd_mount_id(child) != mount_id:
                            raise PruneError("UNSAFE_ENTRY")
                        walk(child, rel, depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(st.st_mode):
                    if (rel not in expected_map or stat.S_IMODE(st.st_mode) != 0o600
                            or st.st_size != expected_map[rel]["size"]):
                        raise PruneError("INTEGRITY")
                    found.add(rel)
                    key = (st.st_dev, st.st_ino)
                    keys.add(key)
                    inode_sizes[key] = st.st_size
                else:
                    raise PruneError("UNSAFE_ENTRY")

        walk(frames_fd)
        if found != set(expected_map):
            raise PruneError("INTEGRITY")
    except PruneError:
        raise
    except (OSError, ValueError, framing.FramingError, receiver.ReceiverError,
            admission.AdmissionError) as exc:
        raise PruneError("INTEGRITY") from exc
    finally:
        if frames_fd is not None:
            os.close(frames_fd)
        os.close(pfd)
    rst = os.stat(point["receipt_name"], dir_fd=dest_fd, follow_symlinks=False)
    rkey = (rst.st_dev, rst.st_ino)
    keys.add(rkey)
    inode_sizes[rkey] = rst.st_size
    allowed_paths = set(expected_top) | {f"frames/{d}" for d in expected_dirs} | {f"frames/{f}" for f in expected_map}
    return keys, {
        "point_obj_key": point_obj_key, "receipt_obj_key": receiver.object_key(rst),
        "allowed_paths": allowed_paths,
    }


def _estimate_reclaimable_bytes(dest_fd, protected, candidates, dest_dev, mount_id):
    if not candidates:
        return 0, {}, {}
    inode_sizes, protected_inodes, candidate_identities = {}, set(), {}
    for point in protected:
        keys, _ = _validate_point_tree_and_collect_inodes(
            dest_fd, point, dest_dev, mount_id, inode_sizes)
        protected_inodes |= keys
    candidate_maps, ref_counts = {}, {}
    for point in candidates:
        keys, identity = _validate_point_tree_and_collect_inodes(
            dest_fd, point, dest_dev, mount_id, inode_sizes)
        candidate_maps[point["run_id"]] = keys
        candidate_identities[point["run_id"]] = identity
        for key in keys:
            ref_counts[key] = ref_counts.get(key, 0) + 1
    exclusive_by_id = {
        point["run_id"]: sum(
            inode_sizes[key] for key in candidate_maps[point["run_id"]]
            if key not in protected_inodes and ref_counts[key] == 1
        )
        for point in candidates
    }
    total = sum(inode_sizes[key] for key in ref_counts if key not in protected_inodes)
    return total, exclusive_by_id, candidate_identities


def _scrub_surviving_points(guard, protected_points):
    verified_inodes = {}
    mount_id = guard._mount_id
    for point in protected_points:
        guard.revalidate()
        pfd = os.open(point["point_name"], _DIR_FLAGS, dir_fd=guard._dest_fd)
        frames_fd = None
        try:
            pst = os.fstat(pfd)
            if (pst.st_uid != os.geteuid() or pst.st_dev != guard.dest_key[0]
                    or stat.S_IMODE(pst.st_mode) != 0o700 or admission.fd_mount_id(pfd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            raw_expected, _ = _read_private_file(pfd, "expected.json", framing.DEFAULT_MAX_METADATA_JSON)
            if hashlib.sha256(raw_expected).hexdigest() != point["manifest_sha256"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            manifest = framing.parse_strict_json(raw_expected)
            expected_map = receiver._manifest(manifest, point["run_id"])
            if point["has_source_index"]:
                raw_index, _ = _read_private_file(pfd, "source-index.json", framing.DEFAULT_MAX_METADATA_JSON)
                if hashlib.sha256(raw_index).hexdigest() != point["source_index_sha256"]:
                    raise PruneError("SURVIVING_POINT_CORRUPT")
                receiver._index(framing.parse_strict_json(raw_index), manifest)
            frames_fd = os.open("frames", _DIR_FLAGS, dir_fd=pfd)
            fst = os.fstat(frames_fd)
            if (fst.st_uid != os.geteuid() or fst.st_dev != guard.dest_key[0]
                    or stat.S_IMODE(fst.st_mode) != 0o700 or admission.fd_mount_id(frames_fd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            expected_dirs = {"/".join(rel.split("/")[:d]) for rel in expected_map for d in (1, 2, 3)}
            found = set()

            def walk(cur_fd, prefix="", depth=1):
                if depth > MAX_DEPTH:
                    raise PruneError("SURVIVING_POINT_CORRUPT")
                for leaf in os.listdir(cur_fd):
                    guard.charge(0)
                    rel = f"{prefix}/{leaf}" if prefix else leaf
                    st = os.stat(leaf, dir_fd=cur_fd, follow_symlinks=False)
                    if stat.S_ISDIR(st.st_mode):
                        if rel not in expected_dirs:
                            raise PruneError("SURVIVING_POINT_CORRUPT")
                        child = os.open(leaf, _DIR_FLAGS, dir_fd=cur_fd)
                        try:
                            cst = os.fstat(child)
                            if (cst.st_uid != os.geteuid() or cst.st_dev != guard.dest_key[0]
                                    or stat.S_IMODE(cst.st_mode) != 0o700
                                    or admission.fd_mount_id(child) != mount_id):
                                raise PruneError("SURVIVING_POINT_CORRUPT")
                            walk(child, rel, depth + 1)
                        finally:
                            os.close(child)
                    elif rel in expected_map:
                        item = expected_map[rel]
                        child = os.open(leaf, _FILE_FLAGS, dir_fd=cur_fd)
                        try:
                            before = os.fstat(child)
                            if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                                    or stat.S_IMODE(before.st_mode) != 0o600
                                    or before.st_dev != guard.dest_key[0]
                                    or before.st_size != item["size"]
                                    or before.st_mtime_ns != item["mtime_ns"]
                                    or admission.fd_mount_id(child) != mount_id):
                                raise PruneError("SURVIVING_POINT_CORRUPT")
                            ikey = (before.st_dev, before.st_ino)
                            cached = verified_inodes.get(ikey)
                            if cached != (item["sha256"], before.st_size, before.st_mtime_ns, before.st_ctime_ns):
                                digest = hashlib.sha256()
                                while True:
                                    guard.charge(0)
                                    chunk = os.read(child, 65536)
                                    if not chunk:
                                        break
                                    digest.update(chunk)
                                if digest.hexdigest() != item["sha256"]:
                                    raise PruneError("SURVIVING_POINT_CORRUPT")
                                if receiver.object_key(os.fstat(child)) != receiver.object_key(before):
                                    raise PruneError("SURVIVING_POINT_CORRUPT")
                                verified_inodes[ikey] = (
                                    item["sha256"], before.st_size, before.st_mtime_ns, before.st_ctime_ns
                                )
                            found.add(rel)
                        finally:
                            os.close(child)
                    else:
                        raise PruneError("SURVIVING_POINT_CORRUPT")

            walk(frames_fd)
            if found != set(expected_map):
                raise PruneError("SURVIVING_POINT_CORRUPT")
        except PruneError:
            raise
        except (OSError, ValueError, framing.FramingError, receiver.ReceiverError,
                admission.AdmissionError) as exc:
            raise PruneError("SURVIVING_POINT_CORRUPT") from exc
        finally:
            if frames_fd is not None:
                os.close(frames_fd)
            os.close(pfd)
    return len(protected_points)


def _write_prune_journal(dest_fd, record):
    data = framing.canonical_json(record)
    fd, created = None, False
    try:
        fd = os.open(PRUNE_JOURNAL_TMP, _CREATE_FLAGS, 0o600, dir_fd=dest_fd)
        created = True
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise PruneError("WRITE_FAILED")
            view = view[written:]
        os.fsync(fd)
        os.close(fd)
        fd = None
        os.replace(PRUNE_JOURNAL_TMP, PRUNE_JOURNAL_FILENAME,
                   src_dir_fd=dest_fd, dst_dir_fd=dest_fd)
        created = False
        os.fsync(dest_fd)
    except OSError as exc:
        raise PruneError(_map_os_error(exc, "WRITE_FAILED")) from exc
    finally:
        if fd is not None:
            os.close(fd)
        if created:
            try:
                os.unlink(PRUNE_JOURNAL_TMP, dir_fd=dest_fd)
            except OSError:
                pass


def _unlink_file_pinned(dir_fd, leaf, dest_dev, mount_id, *, expected_ino=None,
                        require_nlink_one=True, progress=None):
    fd = os.open(leaf, _FILE_FLAGS, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        lst = os.stat(leaf, dir_fd=dir_fd, follow_symlinks=False)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or (stat.S_IMODE(st.st_mode) & 0o077) != 0 or st.st_dev != dest_dev
                or (require_nlink_one and st.st_nlink != 1)
                or (expected_ino is not None and st.st_ino != expected_ino)
                or receiver.object_key(st) != receiver.object_key(lst)
                or admission.fd_mount_id(fd) != mount_id):
            raise PruneError("UNSAFE_ENTRY")
        before_nlink, size = st.st_nlink, st.st_size
        os.unlink(leaf, dir_fd=dir_fd)
        freed = size if before_nlink == 1 else 0
        shared = 1 if before_nlink > 1 else 0
        if progress is not None:
            progress["reclaimed_bytes"] += freed
            progress["preserved_shared_links"] += shared
            progress["files_unlinked"] += 1
        if os.fstat(fd).st_nlink != before_nlink - 1:
            raise PruneError("UNSAFE_ENTRY")
        return freed, shared
    except PruneError:
        raise
    except OSError as exc:
        raise PruneError(_map_os_error(exc)) from exc
    finally:
        os.close(fd)


def _remove_tree_pinned(dest_fd, dir_name, dest_dev, mount_id, guard, *,
                        expected_root_ino=None, allowed_paths=None, progress=None):
    reclaimed, shared, entries_seen = 0, 0, 0

    def walk_remove(parent_fd, name, depth, rel_prefix=""):
        nonlocal reclaimed, shared, entries_seen
        if depth > MAX_DEPTH:
            raise PruneError("INVENTORY_BUDGET_EXCEEDED")
        guard.charge(0)
        child_fd = os.open(name, _DIR_FLAGS, dir_fd=parent_fd)
        try:
            st = os.fstat(child_fd)
            lst = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
            if (st.st_uid != os.geteuid() or st.st_dev != dest_dev
                    or stat.S_IMODE(st.st_mode) != 0o700
                    or (st.st_dev, st.st_ino) != (lst.st_dev, lst.st_ino)
                    or (depth == 0 and expected_root_ino is not None and st.st_ino != expected_root_ino)
                    or admission.fd_mount_id(child_fd) != mount_id):
                raise PruneError("UNSAFE_ENTRY")
            for leaf in sorted(os.listdir(child_fd)):
                entries_seen += 1
                if entries_seen > MAX_ENTRIES:
                    raise PruneError("INVENTORY_BUDGET_EXCEEDED")
                guard.charge(0)
                rel = f"{rel_prefix}/{leaf}" if rel_prefix else leaf
                if allowed_paths is not None and rel not in allowed_paths:
                    raise PruneError("UNSAFE_ENTRY")
                est = os.stat(leaf, dir_fd=child_fd, follow_symlinks=False)
                if est.st_uid != os.geteuid() or est.st_dev != dest_dev:
                    raise PruneError("UNSAFE_ENTRY")
                if stat.S_ISDIR(est.st_mode):
                    walk_remove(child_fd, leaf, depth + 1, rel)
                elif stat.S_ISREG(est.st_mode):
                    bytes_freed, shared_link = _unlink_file_pinned(
                        child_fd, leaf, dest_dev, mount_id,
                        require_nlink_one=False, progress=progress)
                    reclaimed += bytes_freed
                    shared += shared_link
                else:
                    raise PruneError("UNSAFE_ENTRY")
            os.fsync(child_fd)
        finally:
            os.close(child_fd)
        try:
            os.rmdir(name, dir_fd=parent_fd)
            os.fsync(parent_fd)
        except OSError as exc:
            raise PruneError(_map_os_error(exc)) from exc

    walk_remove(dest_fd, dir_name, 0)
    return reclaimed, shared


def _unlink_journal_if_present(dest_fd):
    try:
        os.unlink(PRUNE_JOURNAL_FILENAME, dir_fd=dest_fd)
        os.fsync(dest_fd)
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise PruneError(_map_os_error(exc)) from exc


def _retire_and_delete_point(guard, point, candidate_identity, progress):
    run_id = point["run_id"]
    point_name, receipt_name = point["point_name"], point["receipt_name"]
    retiring_point = RETIRING_POINT_PREFIX + run_id
    retiring_receipt = RETIRING_RECEIPT_PREFIX + run_id + ".json"
    dest_fd, dest_dev, mount_id = guard._dest_fd, guard.dest_key[0], guard._mount_id

    guard.revalidate()
    # Revalidate exact candidate manifest membership and pinned object keys right before retirement.
    _, fresh_identity = _validate_point_tree_and_collect_inodes(dest_fd, point, dest_dev, mount_id, {})
    if (fresh_identity["point_obj_key"] != candidate_identity["point_obj_key"]
            or fresh_identity["receipt_obj_key"] != candidate_identity["receipt_obj_key"]
            or fresh_identity["allowed_paths"] != candidate_identity["allowed_paths"]):
        raise PruneError("UNSAFE_ENTRY")
    pst = os.stat(point_name, dir_fd=dest_fd, follow_symlinks=False)
    rst = os.stat(receipt_name, dir_fd=dest_fd, follow_symlinks=False)
    if (receiver.object_key(pst) != candidate_identity["point_obj_key"]
            or receiver.object_key(rst) != candidate_identity["receipt_obj_key"]):
        raise PruneError("UNSAFE_ENTRY")

    _write_prune_journal(dest_fd, {
        "version": 1, "run_id": run_id, "manifest_sha256": point["manifest_sha256"],
        "point_ino": pst.st_ino, "receipt_ino": rst.st_ino, "phase": "retiring",
    })
    try:
        receiver.rename_exclusive(guard.dest_root, point_name, retiring_point,
                                  expected_parent_key=guard.dest_key,
                                  expected_obj_key=candidate_identity["point_obj_key"])
        progress["retired"] = True
        receiver.rename_exclusive(guard.dest_root, receipt_name, retiring_receipt,
                                  expected_parent_key=guard.dest_key,
                                  expected_obj_key=candidate_identity["receipt_obj_key"])
    except (receiver.ReceiverError, OSError) as exc:
        try:
            cur_names = set(os.listdir(dest_fd))
            if retiring_point in cur_names or retiring_receipt in cur_names:
                progress["retired"] = True
        except OSError:
            pass
        if isinstance(exc, receiver.ReceiverError):
            raise PruneError(exc.code) from exc
        raise PruneError(_map_os_error(exc)) from exc

    _remove_tree_pinned(dest_fd, retiring_point, dest_dev, mount_id, guard,
                        expected_root_ino=pst.st_ino,
                        allowed_paths=candidate_identity["allowed_paths"],
                        progress=progress)
    _unlink_file_pinned(dest_fd, retiring_receipt, dest_dev, mount_id,
                        expected_ino=rst.st_ino, require_nlink_one=True, progress=progress)
    os.fsync(dest_fd)
    _unlink_journal_if_present(dest_fd)
    return {
        "run_id": run_id,
        "manifest_sha256": point["manifest_sha256"],
        "reclaimed_bytes": progress["reclaimed_bytes"],
        "preserved_shared_links": progress["preserved_shared_links"],
    }


def _stat_private_match(dest_fd, name, dest_dev, *, is_dir, expected_ino):
    st = os.stat(name, dir_fd=dest_fd, follow_symlinks=False)
    type_ok = stat.S_ISDIR(st.st_mode) if is_dir else (stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    mode_ok = stat.S_IMODE(st.st_mode) == (0o700 if is_dir else 0o600)
    if not type_ok or not mode_ok or st.st_uid != os.geteuid() or st.st_dev != dest_dev or st.st_ino != expected_ino:
        raise PruneError("INTEGRITY")
    return st


def _recover_retiring(guard, *, apply_changes=False, camera_scratch_dirs=None, allow_no_scratch=False):
    if apply_changes and not camera_scratch_dirs and not allow_no_scratch:
        raise PruneError("SCRATCH_INSPECTION_REQUIRED")
    dest_fd, dest_dev, mount_id = guard._dest_fd, guard.dest_key[0], guard._mount_id
    names = set(os.listdir(dest_fd))
    journal = admission.read_prune_journal(dest_fd)
    if journal == "INVALID":
        raise PruneError("INTEGRITY")

    retiring_ids = set()
    for name in names:
        m = _RETIRING_RE.fullmatch(name)
        if m:
            retiring_ids.add(m.group(1) or m.group(2))
    has_tmp = PRUNE_JOURNAL_TMP in names
    if journal is None:
        if retiring_ids:
            # Never treat stray unjournaled retiring-* entries as deletion authority.
            raise PruneError("INTEGRITY")
        if not apply_changes:
            return {
                "ok": True, "dry_run": True, "recover_retiring": True,
                "retiring_points": [], "stale_journal_tmp": has_tmp,
                "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }
        with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
            if has_tmp:
                _unlink_file_pinned(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id, require_nlink_one=True)
                os.fsync(dest_fd)
        return {
            "ok": True, "dry_run": False, "recover_retiring": True,
            "retiring_points": [], "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
        }

    run_id = journal["run_id"]
    if retiring_ids - {run_id}:
        raise PruneError("INTEGRITY")
    point_name, receipt_name = f"point-{run_id}", f"receipt-{run_id}.json"
    retiring_point = RETIRING_POINT_PREFIX + run_id
    retiring_receipt = RETIRING_RECEIPT_PREFIX + run_id + ".json"
    has_live_point, has_live_receipt = point_name in names, receipt_name in names
    has_ret_point, has_ret_receipt = retiring_point in names, retiring_receipt in names

    # Validate exact legal crash states against journaled inodes and manifest hash.
    if has_live_point and has_ret_point:
        raise PruneError("INTEGRITY")
    if has_live_receipt and has_ret_receipt:
        raise PruneError("INTEGRITY")
    if has_live_point and has_ret_receipt:
        raise PruneError("INTEGRITY")

    if has_live_point:
        # State A: crashed before point rename; verify live pair matches journal and abort retirement cleanly.
        if not has_live_receipt:
            raise PruneError("INTEGRITY")
        _stat_private_match(dest_fd, point_name, dest_dev, is_dir=True, expected_ino=journal["point_ino"])
        _stat_private_match(dest_fd, receipt_name, dest_dev, is_dir=False, expected_ino=journal["receipt_ino"])
        if not apply_changes:
            return {
                "ok": True, "dry_run": True, "recover_retiring": True,
                "retiring_points": [], "stale_journal_tmp": has_tmp,
                "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }
        with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
            _unlink_journal_if_present(dest_fd)
            if has_tmp:
                _unlink_file_pinned(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id, require_nlink_one=True)
                os.fsync(dest_fd)
        return {
            "ok": True, "dry_run": False, "recover_retiring": True,
            "retiring_points": [], "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
        }

    # State B (between renames) or State C (post-rename cleanup):
    if has_live_receipt and not has_ret_point:
        raise PruneError("INTEGRITY")
    if has_ret_point and not has_live_receipt and not has_ret_receipt:
        # Deletion order removes retiring-point before retiring-receipt; a retiring point without either receipt is illegal.
        raise PruneError("INTEGRITY")
    if has_ret_point:
        _stat_private_match(dest_fd, retiring_point, dest_dev, is_dir=True, expected_ino=journal["point_ino"])
    live_receipt_stat = None
    if has_live_receipt:
        live_receipt_stat = _stat_private_match(
            dest_fd, receipt_name, dest_dev, is_dir=False, expected_ino=journal["receipt_ino"])
        raw_rec, _ = _read_private_file(dest_fd, receipt_name, 65536)
        rec_obj = framing.parse_strict_json(raw_rec)
        if (not isinstance(rec_obj, dict) or rec_obj.get("run_id") != run_id
                or rec_obj.get("manifest_sha256") != journal["manifest_sha256"]):
            raise PruneError("INTEGRITY")
    if has_ret_receipt:
        _stat_private_match(dest_fd, retiring_receipt, dest_dev, is_dir=False, expected_ino=journal["receipt_ino"])
        raw_ret_rec, _ = _read_private_file(dest_fd, retiring_receipt, 65536)
        ret_rec_obj = framing.parse_strict_json(raw_ret_rec)
        if (not isinstance(ret_rec_obj, dict) or ret_rec_obj.get("run_id") != run_id
                or ret_rec_obj.get("manifest_sha256") != journal["manifest_sha256"]):
            raise PruneError("INTEGRITY")

    if not apply_changes:
        return {
            "ok": True, "dry_run": True, "recover_retiring": True,
            "retiring_points": [run_id], "stale_journal_tmp": has_tmp,
            "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
        }

    with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
        inspected = guard.inspect_points()
        if inspected["corrupt"] or not inspected["verified"]:
            raise PruneError("INTEGRITY")
        latest_id = inspected["verified"][-1]["run_id"]
        if run_id == latest_id:
            raise PruneError("PROTECTED_POINT_REFUSED")
        guard.revalidate()
        progress = {"reclaimed_bytes": 0, "preserved_shared_links": 0, "files_unlinked": 0, "retired": True}
        if has_live_receipt:
            receiver.rename_exclusive(guard.dest_root, receipt_name, retiring_receipt,
                                      expected_parent_key=guard.dest_key,
                                      expected_obj_key=receiver.object_key(live_receipt_stat))
            has_ret_receipt = True
        if has_ret_point:
            _remove_tree_pinned(dest_fd, retiring_point, dest_dev, mount_id, guard,
                                expected_root_ino=journal["point_ino"], progress=progress)
        if has_ret_receipt:
            _unlink_file_pinned(dest_fd, retiring_receipt, dest_dev, mount_id,
                                expected_ino=journal["receipt_ino"], require_nlink_one=True, progress=progress)
        if has_tmp:
            _unlink_file_pinned(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id, require_nlink_one=True)
        os.fsync(dest_fd)
        _unlink_journal_if_present(dest_fd)
    return {
        "ok": True, "dry_run": False, "recover_retiring": True,
        "retiring_points": [run_id],
        "recovered_points": [{"run_id": run_id, "reclaimed_bytes": progress["reclaimed_bytes"],
                              "preserved_shared_links": progress["preserved_shared_links"]}],
        "reclaimed_bytes": progress["reclaimed_bytes"],
        "preserved_shared_links": progress["preserved_shared_links"],
    }


def prune_points(dest_root, *, explicit_points=None, keep_last=None, keep_days=None,
                 older_than=None, pins=None, active_anchors=None, camera_scratch_dirs=None,
                 recover_retiring=False, verify_only=False, apply_changes=False,
                 allow_no_scratch=False, confirm_plan=None, now_ms=None,
                 deadline=None, mount_witness=None):
    if recover_retiring:
        if any(x is not None for x in (explicit_points, keep_last, keep_days, older_than)) or verify_only:
            raise PruneError("INVALID_ARGUMENT")
        with admission.DestinationGuard(
                dest_root, lock=bool(apply_changes), min_free_bytes=0, min_free_inodes=0,
                deadline=deadline, mount_witness=mount_witness, require_private_root=True) as guard:
            return _recover_retiring(guard, apply_changes=bool(apply_changes),
                                     camera_scratch_dirs=camera_scratch_dirs,
                                     allow_no_scratch=bool(allow_no_scratch))

    if apply_changes and verify_only:
        raise PruneError("INVALID_ARGUMENT")
    if explicit_points is not None:
        if any(x is not None for x in (keep_last, keep_days, older_than)):
            raise PruneError("INVALID_ARGUMENT")
        if (not explicit_points or any(not isinstance(p, str) or not admission.RUN_ID_RE.fullmatch(p)
                                       for p in explicit_points)
                or len(set(explicit_points)) != len(explicit_points)):
            raise PruneError("INVALID_ARGUMENT")
        policy = None
    elif verify_only and all(x is None for x in (keep_last, keep_days, older_than)):
        # Verify-only mode with no --point / policy verifies ALL surviving points (empty candidate set).
        explicit_points = []
        policy = None
    else:
        resolved_now = int(time.time() * 1000) if now_ms is None else now_ms
        policy = validate_prune_policy(keep_last=keep_last, keep_days=keep_days,
                                       older_than=older_than, now_ms=resolved_now)

    caller_pins = _validate_id_list(pins)
    caller_anchors = _validate_id_list(active_anchors)
    needs_confirm = bool(apply_changes or verify_only)
    if needs_confirm:
        if not isinstance(confirm_plan, str) or not admission.SHA256_RE.fullmatch(confirm_plan):
            raise PruneError("CONFIRMATION_REQUIRED")
        if not camera_scratch_dirs and not allow_no_scratch:
            raise PruneError("SCRATCH_INSPECTION_REQUIRED")
    elif confirm_plan is not None:
        raise PruneError("INVALID_ARGUMENT")

    with admission.DestinationGuard(
            dest_root, lock=needs_confirm, min_free_bytes=0, min_free_inodes=0,
            deadline=deadline, mount_witness=mount_witness, require_private_root=True) as guard:
        names = set(os.listdir(guard._dest_fd))
        if (PRUNE_JOURNAL_FILENAME in names or PRUNE_JOURNAL_TMP in names
                or any(n.startswith(RETIRING_POINT_PREFIX) or n.startswith(RETIRING_RECEIPT_PREFIX)
                       for n in names)):
            raise PruneError("RETIRING_CLEANUP_REQUIRED")
        with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=needs_confirm) as scratch_locks:
            file_pins = _read_pins(guard._dest_fd)
            inspected = guard.inspect_points()
            if inspected["corrupt"]:
                raise PruneError("INTEGRITY")
            if inspected["incomplete_publications"]:
                raise PruneError("INCOMPLETE_PUBLICATION")
            if inspected.get("retiring"):
                raise PruneError("RETIRING_CLEANUP_REQUIRED")
            verified = inspected["verified"]
            if len(verified) > MAX_POINTS:
                raise PruneError("INVENTORY_BUDGET_EXCEEDED")

            protected, candidates = _plan_points(
                verified, explicit_points=explicit_points, policy=policy,
                pinned_ids=[*file_pins, *caller_pins], active_anchors=caller_anchors,
            )
            plan_sha256 = compute_plan_sha256(protected, candidates)
            reclaim_estimate, exclusive_by_id, candidate_identities = _estimate_reclaimable_bytes(
                guard._dest_fd, protected, candidates, guard.dest_key[0], guard._mount_id)

            if not needs_confirm:
                return {
                    "ok": True, "dry_run": True, "automatic_deletion_enabled": False,
                    "plan_sha256": plan_sha256,
                    "protected_points": [{"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                                          "protection_reasons": p["protection_reasons"]} for p in protected],
                    "candidates": [{"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                                    "exclusive_bytes": exclusive_by_id.get(p["run_id"], 0),
                                    "reason": p["reason"]} for p in candidates],
                    "reclaimable_bytes_estimate": reclaim_estimate,
                }

            if plan_sha256 != confirm_plan:
                raise PruneError("PLAN_MISMATCH")

            should_scrub = bool(candidates or (verify_only and protected))
            surviving_verified = _scrub_surviving_points(guard, protected) if should_scrub else 0
            # Re-verify pins and scratch directories immediately after scrubbing before any mutation.
            if _read_pins(guard._dest_fd) != file_pins:
                raise PruneError("PLAN_MISMATCH")
            scratch_locks.reverify()
            guard.revalidate()

            if verify_only:
                return {
                    "ok": True, "dry_run": True, "verify_only": True,
                    "automatic_deletion_enabled": False,
                    "plan_sha256": plan_sha256,
                    "surviving_points_verified": surviving_verified,
                }

            deleted, failed = [], []
            total_reclaimed, total_shared = 0, 0
            oldest_first = list(reversed(candidates))
            for idx, point in enumerate(oldest_first):
                progress = {"reclaimed_bytes": 0, "preserved_shared_links": 0,
                            "files_unlinked": 0, "retired": False}
                try:
                    scratch_locks.reverify()
                    outcome = _retire_and_delete_point(
                        guard, point, candidate_identities[point["run_id"]], progress)
                    deleted.append(outcome)
                    total_reclaimed += outcome["reclaimed_bytes"]
                    total_shared += outcome["preserved_shared_links"]
                except Exception as exc:
                    code = getattr(exc, "code", None)
                    if not isinstance(code, str):
                        code = _map_os_error(exc) if isinstance(exc, OSError) else "PRUNE_IO_FAILED"
                    total_reclaimed += progress["reclaimed_bytes"]
                    total_shared += progress["preserved_shared_links"]
                    mutated = bool(deleted or progress["retired"] or progress["files_unlinked"] > 0)
                    failed.append({"run_id": point["run_id"], "manifest_sha256": point["manifest_sha256"],
                                   "error_code": code, "retired": progress["retired"],
                                   "files_unlinked": progress["files_unlinked"]})
                    remaining = oldest_first[idx + 1:]
                    preserved = [
                        {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                         "reason": "protected"} for p in protected
                    ] + [
                        {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                         "reason": "aborted_after_prior_error"} for p in remaining
                    ]
                    partial = {
                        "ok": False, "dry_run": False, "partial": True, "mutated": mutated,
                        "automatic_deletion_enabled": False, "error_code": code,
                        "plan_sha256": plan_sha256,
                        "surviving_points_verified": surviving_verified,
                        "deleted_points": deleted, "failed_points": failed,
                        "preserved_points": preserved,
                        "reclaimed_bytes": total_reclaimed,
                        "preserved_shared_links": total_shared,
                    }
                    raise PruneError(code, partial_result=partial) from exc

            return {
                "ok": True, "dry_run": False, "automatic_deletion_enabled": False,
                "plan_sha256": plan_sha256,
                "surviving_points_verified": surviving_verified,
                "deleted_points": deleted,
                "failed_points": [],
                "preserved_points": [
                    {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                     "protection_reasons": p["protection_reasons"]} for p in protected
                ],
                "reclaimed_bytes": total_reclaimed,
                "preserved_shared_links": total_shared,
            }
