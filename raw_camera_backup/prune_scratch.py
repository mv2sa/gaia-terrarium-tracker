"""C14 scratch lock fencing and crash-safe retirement recovery for raw camera pruning."""

import contextlib
import ctypes
import errno
import fcntl
import hashlib
import os
import re
import secrets
import stat

from . import admission, framing, receiver

PRUNE_JOURNAL_FILENAME = ".c15-prune-journal.json"
PRUNE_JOURNAL_TMP = ".c15-prune-journal.json.tmp"
PRUNE_JOURNAL_STAGE = ".c15-prune-journal.json.stage"
QUARANTINE_DIR_PREFIX = admission.QUARANTINE_DIR_PREFIX
RESTORE_LOCK_FILENAME = ".c14-restore.lock"
AUDIT_LEDGER_FILENAME = "retention-audit.json"
MAX_AUDIT_LEDGER_BYTES = 4 * 1024 * 1024
RETIRING_POINT_PREFIX = "retiring-point-"
RETIRING_RECEIPT_PREFIX = "retiring-receipt-"
_RETIRING_RE = re.compile(r"(?:retiring-point-([0-9a-f]{32})|retiring-receipt-([0-9a-f]{32})\.json)")
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_CREATE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
_LOCK_CREATE_FLAGS = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
MAX_DEPTH = 16
MAX_ENTRIES = 200000
MAX_MERGE_JOURNAL_BYTES = 16 * 1024 * 1024


class PruneError(Exception):
    def __init__(self, code, *, partial_result=None):
        self.code = code
        self.partial_result = partial_result
        super().__init__(code)


def map_os_error(exc, default_code="PRUNE_IO_FAILED"):
    err = getattr(exc, "errno", None)
    if err == errno.ENOSPC:
        return "DISK_FULL"
    if err == errno.ELOOP:
        return "UNSAFE_ENTRY"
    return default_code


def renameat2_noreplace(src_dir_fd, src_name, dst_dir_fd, dst_name):
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        fn = libc.renameat2
    except AttributeError as exc:
        raise OSError(errno.ENOSYS, "renameat2 unavailable") from exc
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    rc = fn(src_dir_fd, os.fsencode(src_name), dst_dir_fd, os.fsencode(dst_name), 1)
    if rc:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def read_private_file(dir_fd, filename, max_bytes, *, allow_readonly_mode=False):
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


def open_private_dir_path(path_str):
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


def _open_scratch_lock_fd(dir_fd, dir_dev, dir_mount_id, *, create_lock):
    lock_fd = None
    try:
        if create_lock:
            try:
                lock_fd = os.open(RESTORE_LOCK_FILENAME, _LOCK_CREATE_FLAGS, 0o600, dir_fd=dir_fd)
            except OSError as exc:
                if exc.errno in (errno.EACCES, errno.EROFS):
                    lock_fd = os.open(RESTORE_LOCK_FILENAME, _FILE_FLAGS, dir_fd=dir_fd)
                else:
                    raise
        else:
            try:
                lock_fd = os.open(RESTORE_LOCK_FILENAME, _FILE_FLAGS, dir_fd=dir_fd)
            except FileNotFoundError:
                return None, None
        st = os.fstat(lock_fd)
        lst = os.stat(RESTORE_LOCK_FILENAME, dir_fd=dir_fd, follow_symlinks=False)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or (stat.S_IMODE(st.st_mode) & 0o077) != 0
                or st.st_nlink != 1 or st.st_dev != dir_dev
                or receiver.object_key(st) != receiver.object_key(lst)
                or admission.fd_mount_id(lock_fd) != dir_mount_id):
            raise PruneError("ACTIVE_RESTORE_LOCK")
        return lock_fd, st
    except PruneError:
        if lock_fd is not None:
            os.close(lock_fd)
        raise
    except (OSError, admission.AdmissionError) as exc:
        if lock_fd is not None:
            os.close(lock_fd)
        raise PruneError("ACTIVE_RESTORE_LOCK") from exc


def _verify_completed_scratch_records(dir_fd):
    try:
        receipt_raw, receipt_stat = read_private_file(
            dir_fd, "restore-receipt.json", 65536, allow_readonly_mode=True)
        receipt = framing.parse_strict_json(receipt_raw)
        journal_raw, journal_stat = read_private_file(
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
    return receipt_stat, journal_stat


def verify_one_scratch(scratch_path, *, hold_locks=False, expected_lock_key=None):
    try:
        dir_fd = open_private_dir_path(scratch_path)
    except PruneError:
        raise
    except OSError as exc:
        raise PruneError("ACTIVE_RESTORE_LOCK") from exc
    lock_fd = None
    try:
        dir_stat = os.fstat(dir_fd)
        dir_mount_id = admission.fd_mount_id(dir_fd)
        lock_fd, lock_stat = _open_scratch_lock_fd(
            dir_fd, dir_stat.st_dev, dir_mount_id, create_lock=hold_locks)
        if expected_lock_key is not None:
            if lock_stat is None or receiver.object_key(lock_stat) != expected_lock_key:
                raise PruneError("ACTIVE_RESTORE_LOCK")
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise PruneError("ACTIVE_RESTORE_LOCK") from exc
        entries = set(os.listdir(dir_fd))
        non_lock_entries = entries - {RESTORE_LOCK_FILENAME}
        if non_lock_entries:
            if any(name == ".c14-journal.tmp" or name.startswith("pending-restore-")
                   for name in non_lock_entries):
                raise PruneError("ACTIVE_RESTORE_LOCK")
            receipt_stat, journal_stat = _verify_completed_scratch_records(dir_fd)
            checks = (("restore-receipt.json", receipt_stat), ("merge-journal.json", journal_stat))
        else:
            checks = ()
        if lock_fd is not None:
            checks = ((RESTORE_LOCK_FILENAME, lock_stat),) + checks
            for fname, before_st in checks:
                after_st = os.stat(fname, dir_fd=dir_fd, follow_symlinks=False)
                if receiver.object_key(after_st) != receiver.object_key(before_st):
                    raise PruneError("ACTIVE_RESTORE_LOCK")
            if hold_locks:
                held_fd = lock_fd
                lock_fd = None
                return held_fd, receiver.object_key(lock_stat)
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        else:
            try:
                os.stat(RESTORE_LOCK_FILENAME, dir_fd=dir_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise PruneError("ACTIVE_RESTORE_LOCK")
        return None, None
    except PruneError:
        raise
    except (OSError, admission.AdmissionError) as exc:
        raise PruneError("ACTIVE_RESTORE_LOCK") from exc
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        os.close(dir_fd)


class HoldCameraScratchLocks:
    """Verify configured C14 scratch roots and hold shared .c14-restore.lock flocks on a stable inode."""

    def __init__(self, scratch_dirs, *, hold_locks=False):
        self.scratch_dirs = list(scratch_dirs or ())
        self.hold_locks = bool(hold_locks)
        self._held = []

    def __enter__(self):
        try:
            for scratch_path in self.scratch_dirs:
                fd, key = verify_one_scratch(scratch_path, hold_locks=self.hold_locks)
                if self.hold_locks and fd is None:
                    raise PruneError("ACTIVE_RESTORE_LOCK")
                if fd is not None:
                    self._held.append((scratch_path, fd, key))
            return self
        except BaseException:
            self.close()
            raise

    def reverify(self):
        if self.hold_locks:
            for scratch_path, held_fd, held_key in self._held:
                try:
                    if receiver.object_key(os.fstat(held_fd)) != held_key:
                        raise PruneError("ACTIVE_RESTORE_LOCK")
                except OSError as exc:
                    raise PruneError("ACTIVE_RESTORE_LOCK") from exc
                verify_one_scratch(scratch_path, hold_locks=False, expected_lock_key=held_key)
        else:
            for scratch_path in self.scratch_dirs:
                verify_one_scratch(scratch_path, hold_locks=False)

    def close(self):
        # Never unlink .c14-restore.lock so C14 restore and C15 prune always synchronize on one stable inode.
        while self._held:
            _, fd, _ = self._held.pop()
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(fd)

    def __exit__(self, *args):
        self.close()


def _stat_private_match(dest_fd, name, dest_dev, *, is_dir, expected_ino):
    st = os.stat(name, dir_fd=dest_fd, follow_symlinks=False)
    type_ok = stat.S_ISDIR(st.st_mode) if is_dir else (stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    mode_ok = stat.S_IMODE(st.st_mode) == (0o700 if is_dir else 0o600)
    if not type_ok or not mode_ok or st.st_uid != os.geteuid() or st.st_dev != dest_dev or st.st_ino != expected_ino:
        raise PruneError("INTEGRITY")
    return st


def _verify_retiring_tree_subset(dest_fd, dir_name, dest_dev, mount_id, expected_root_ino,
                                 allowed_paths, entry_identities, expected_manifest_sha256):
    entries_seen = 0

    def walk(parent_fd, name, depth, rel_prefix="", expected_dir_ino=None):
        nonlocal entries_seen
        if depth > MAX_DEPTH:
            raise PruneError("INVENTORY_BUDGET_EXCEEDED")
        child_fd = os.open(name, _DIR_FLAGS, dir_fd=parent_fd)
        try:
            st = os.fstat(child_fd)
            lst = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
            if (st.st_uid != os.geteuid() or st.st_dev != dest_dev
                    or stat.S_IMODE(st.st_mode) != 0o700
                    or (st.st_dev, st.st_ino) != (lst.st_dev, lst.st_ino)
                    or (depth == 0 and st.st_ino != expected_root_ino)
                    or (depth > 0 and expected_dir_ino is not None and st.st_ino != expected_dir_ino)
                    or admission.fd_mount_id(child_fd) != mount_id):
                raise PruneError("UNSAFE_ENTRY")
            for leaf in sorted(os.listdir(child_fd)):
                entries_seen += 1
                if entries_seen > MAX_ENTRIES:
                    raise PruneError("INVENTORY_BUDGET_EXCEEDED")
                rel = f"{rel_prefix}/{leaf}" if rel_prefix else leaf
                if rel not in allowed_paths or rel not in entry_identities:
                    raise PruneError("UNSAFE_ENTRY")
                expected_ident = entry_identities[rel]
                est = os.stat(leaf, dir_fd=child_fd, follow_symlinks=False)
                if est.st_uid != os.geteuid() or est.st_dev != dest_dev or est.st_ino != expected_ident["ino"]:
                    raise PruneError("UNSAFE_ENTRY")
                if stat.S_ISDIR(est.st_mode):
                    if not expected_ident["is_dir"]:
                        raise PruneError("UNSAFE_ENTRY")
                    walk(child_fd, leaf, depth + 1, rel, expected_dir_ino=expected_ident["ino"])
                elif stat.S_ISREG(est.st_mode):
                    if expected_ident["is_dir"] or stat.S_IMODE(est.st_mode) != 0o600:
                        raise PruneError("UNSAFE_ENTRY")
                    if rel == "expected.json":
                        raw, _ = read_private_file(child_fd, leaf, framing.DEFAULT_MAX_METADATA_JSON)
                        if hashlib.sha256(raw).hexdigest() != expected_manifest_sha256:
                            raise PruneError("INTEGRITY")
                else:
                    raise PruneError("UNSAFE_ENTRY")
        finally:
            os.close(child_fd)

    try:
        walk(dest_fd, dir_name, 0)
    except PruneError:
        raise
    except (OSError, ValueError, admission.AdmissionError) as exc:
        raise PruneError("INTEGRITY") from exc


def _receipt_order_key(rec_obj, rec_stat, run_id):
    inventory_ns = rec_obj.get("inventory_ns")
    if type(inventory_ns) is not int or inventory_ns < 0:
        raise PruneError("INTEGRITY")
    published_seq = rec_obj.get("published_seq", 0)
    if type(published_seq) is not int or published_seq < 0:
        raise PruneError("INTEGRITY")
    published_ns = rec_obj.get("published_ns")
    if type(published_ns) is not int or published_ns <= 0:
        published_ns = rec_stat.st_mtime_ns
    return (published_seq, published_ns, inventory_ns, run_id)


def revalidate_camera_survivors(guard, survivor_records, *, unlinked_inodes=None):
    """Revalidate scrubbed protected camera points, catching same-size mtime-preserved corruption via ctime + SHA-256."""
    guard.revalidate()
    dest_fd, dest_dev, mount_id = guard._dest_fd, guard.dest_key[0], guard._mount_id
    allowed_decrements = dict(unlinked_inodes) if unlinked_inodes else {}
    consumed_deltas = {}
    rehashed_inodes = {}
    for rec in survivor_records:
        guard.charge(0)
        pfd = None
        frames_fd = None
        try:
            rst = os.stat(rec["receipt_name"], dir_fd=dest_fd, follow_symlinks=False)
            if receiver.object_key(rst) != rec["receipt_obj_key"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            pfd = os.open(rec["point_name"], _DIR_FLAGS, dir_fd=dest_fd)
            pst = os.fstat(pfd)
            plst = os.stat(rec["point_name"], dir_fd=dest_fd, follow_symlinks=False)
            if (receiver.object_key(pst) != rec["point_obj_key"]
                    or receiver.object_key(plst) != rec["point_obj_key"]
                    or admission.fd_mount_id(pfd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            if "point_entries" in rec and tuple(sorted(os.listdir(pfd))) != rec["point_entries"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            est = os.stat("expected.json", dir_fd=pfd, follow_symlinks=False)
            if receiver.object_key(est) != rec["expected_json_key"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            if rec["source_index_key"] is not None:
                ist = os.stat("source-index.json", dir_fd=pfd, follow_symlinks=False)
                if receiver.object_key(ist) != rec["source_index_key"]:
                    raise PruneError("SURVIVING_POINT_CORRUPT")
            frames_fd = os.open("frames", _DIR_FLAGS, dir_fd=pfd)
            fst = os.fstat(frames_fd)
            if (receiver.object_key(fst) != rec["frames_dir_key"]
                    or admission.fd_mount_id(frames_fd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            dir_meta = rec.get("dirs") or {}
            if dir_meta:
                for rel_dir in sorted(dir_meta, key=lambda s: (s.count("/"), s)):
                    guard.charge(0)
                    exp_dir_key, exp_entries = dir_meta[rel_dir]
                    if not rel_dir:
                        if (receiver.object_key(os.fstat(frames_fd)) != exp_dir_key
                                or tuple(sorted(os.listdir(frames_fd))) != exp_entries):
                            raise PruneError("SURVIVING_POINT_CORRUPT")
                        continue
                    d_cur = frames_fd
                    d_opened = []
                    try:
                        for seg in rel_dir.split("/"):
                            nxt = os.open(seg, _DIR_FLAGS, dir_fd=d_cur)
                            d_opened.append(nxt)
                            d_cur = nxt
                            if admission.fd_mount_id(nxt) != mount_id:
                                raise PruneError("SURVIVING_POINT_CORRUPT")
                        if (receiver.object_key(os.fstat(d_cur)) != exp_dir_key
                                or tuple(sorted(os.listdir(d_cur))) != exp_entries):
                            raise PruneError("SURVIVING_POINT_CORRUPT")
                    finally:
                        for fd in reversed(d_opened):
                            os.close(fd)
            for rel, expected_meta in list(rec["frames"].items()):
                guard.charge(0)
                exp_dev, exp_ino, exp_uid, exp_mode, exp_size, exp_mtime, exp_ctime, exp_nlink, exp_sha = expected_meta
                parts = rel.split("/")
                cur_fd = frames_fd
                opened = []
                try:
                    for seg in parts[:-1]:
                        nxt = os.open(seg, _DIR_FLAGS, dir_fd=cur_fd)
                        opened.append(nxt)
                        cur_fd = nxt
                        if admission.fd_mount_id(nxt) != mount_id:
                            raise PruneError("SURVIVING_POINT_CORRUPT")
                    st = os.stat(parts[-1], dir_fd=cur_fd, follow_symlinks=False)
                    if (not stat.S_ISREG(st.st_mode) or st.st_nlink < 1 or st.st_nlink > exp_nlink
                            or st.st_dev != dest_dev
                            or (st.st_dev, st.st_ino, st.st_uid, stat.S_IMODE(st.st_mode),
                                st.st_size, st.st_mtime_ns)
                            != (exp_dev, exp_ino, exp_uid, exp_mode, exp_size, exp_mtime)):
                        raise PruneError("SURVIVING_POINT_CORRUPT")
                    if st.st_ctime_ns != exp_ctime or st.st_nlink != exp_nlink:
                        # Permit ctime/nlink changes ONLY for orchestrator-unlinked shared hardlinks,
                        # and still re-verify the full SHA-256 content hash!
                        ikey = (st.st_dev, st.st_ino)
                        delta = exp_nlink - st.st_nlink
                        if delta < 1 or delta > allowed_decrements.get(ikey, 0):
                            raise PruneError("SURVIVING_POINT_CORRUPT")
                        cached = rehashed_inodes.get(ikey)
                        if cached != (exp_sha, st.st_size, st.st_mtime_ns, st.st_ctime_ns):
                            ffd = os.open(parts[-1], _FILE_FLAGS, dir_fd=cur_fd)
                            try:
                                before = os.fstat(ffd)
                                if (receiver.object_key(before) != receiver.object_key(st)
                                        or admission.fd_mount_id(ffd) != mount_id):
                                    raise PruneError("SURVIVING_POINT_CORRUPT")
                                digest = hashlib.sha256()
                                while True:
                                    guard.charge(0)
                                    chunk = os.read(ffd, 65536)
                                    if not chunk:
                                        break
                                    digest.update(chunk)
                                if (digest.hexdigest() != exp_sha
                                        or receiver.object_key(os.fstat(ffd)) != receiver.object_key(before)):
                                    raise PruneError("SURVIVING_POINT_CORRUPT")
                                rehashed_inodes[ikey] = (exp_sha, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
                            finally:
                                os.close(ffd)
                        consumed_deltas[ikey] = max(consumed_deltas.get(ikey, 0), delta)
                        rec["frames"][rel] = (
                            exp_dev, exp_ino, exp_uid, exp_mode, exp_size, exp_mtime,
                            st.st_ctime_ns, st.st_nlink, exp_sha,
                        )
                finally:
                    for fd in reversed(opened):
                        os.close(fd)
        except PruneError:
            raise
        except (OSError, admission.AdmissionError) as exc:
            raise PruneError("SURVIVING_POINT_CORRUPT") from exc
        finally:
            if frames_fd is not None:
                os.close(frames_fd)
            if pfd is not None:
                os.close(pfd)
    if unlinked_inodes is not None:
        for ikey, delta in consumed_deltas.items():
            remaining = unlinked_inodes.get(ikey, 0) - delta
            if remaining <= 0:
                unlinked_inodes.pop(ikey, None)
            else:
                unlinked_inodes[ikey] = remaining


def write_prune_journal(dest_fd, record, *, tmp_name=PRUNE_JOURNAL_TMP):
    data = framing.canonical_json(record)
    fd, created = None, False
    try:
        fd = os.open(tmp_name, _CREATE_FLAGS, 0o600, dir_fd=dest_fd)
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
        os.replace(tmp_name, PRUNE_JOURNAL_FILENAME, src_dir_fd=dest_fd, dst_dir_fd=dest_fd)
        created = False
        os.fsync(dest_fd)
    except OSError as exc:
        raise PruneError(map_os_error(exc, "WRITE_FAILED")) from exc
    finally:
        if fd is not None:
            os.close(fd)
        if created:
            with contextlib.suppress(OSError):
                os.unlink(tmp_name, dir_fd=dest_fd)


def unlink_journal_if_present(dest_fd):
    try:
        os.unlink(PRUNE_JOURNAL_FILENAME, dir_fd=dest_fd)
        os.fsync(dest_fd)
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise PruneError(map_os_error(exc)) from exc


def open_quarantine_dir(dest_fd, dest_dev, mount_id):
    name = f"{QUARANTINE_DIR_PREFIX}{secrets.token_hex(16)}.d"
    fd = None
    try:
        os.mkdir(name, 0o700, dir_fd=dest_fd)
        os.fsync(dest_fd)
        fd = os.open(name, _DIR_FLAGS, dir_fd=dest_fd)
        qdst = os.fstat(fd)
        if (not stat.S_ISDIR(qdst.st_mode) or qdst.st_uid != os.geteuid()
                or qdst.st_dev != dest_dev or stat.S_IMODE(qdst.st_mode) != 0o700
                or qdst.st_nlink not in (1, 2) or admission.fd_mount_id(fd) != mount_id):
            raise PruneError("UNSAFE_ENTRY")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return name, fd, qdst.st_ino
    except Exception as exc:
        if fd is not None:
            os.close(fd)
        with contextlib.suppress(OSError):
            os.rmdir(name, dir_fd=dest_fd)
        if isinstance(exc, PruneError):
            raise
        raise PruneError(map_os_error(exc, "WRITE_FAILED")) from exc


def verify_quarantine_dir_state(q_fd, q_ino, dest_dev, mount_id, expected_leaf):
    qdst = os.fstat(q_fd)
    if (qdst.st_uid != os.geteuid() or qdst.st_dev != dest_dev
            or stat.S_IMODE(qdst.st_mode) != 0o700 or qdst.st_nlink not in (1, 2)
            or qdst.st_ino != q_ino or admission.fd_mount_id(q_fd) != mount_id
            or os.listdir(q_fd) != [expected_leaf]):
        raise PruneError("UNSAFE_ENTRY")


def _open_existing_quarantine_dir(dest_fd, q_name, dest_dev, mount_id, expected_ino=None):
    if not admission.QUARANTINE_DIR_RE.fullmatch(q_name):
        raise PruneError("INTEGRITY")
    q_fd = None
    try:
        q_fd = os.open(q_name, _DIR_FLAGS, dir_fd=dest_fd)
        qdst = os.fstat(q_fd)
        if (not stat.S_ISDIR(qdst.st_mode) or qdst.st_uid != os.geteuid()
                or qdst.st_dev != dest_dev or stat.S_IMODE(qdst.st_mode) != 0o700
                or qdst.st_nlink not in (1, 2)
                or (expected_ino is not None and qdst.st_ino != expected_ino)
                or admission.fd_mount_id(q_fd) != mount_id):
            raise PruneError("UNSAFE_ENTRY")
        try:
            fcntl.flock(q_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise PruneError("DESTINATION_BUSY") from exc
        return q_fd, qdst.st_ino, os.listdir(q_fd)
    except Exception:
        if q_fd is not None:
            os.close(q_fd)
        raise


def _unlink_stale_stage_if_present(dest_fd, dest_dev):
    try:
        st = os.stat(PRUNE_JOURNAL_STAGE, dir_fd=dest_fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    _stat_private_match(dest_fd, PRUNE_JOURNAL_STAGE, dest_dev, is_dir=False, expected_ino=st.st_ino)
    os.unlink(PRUNE_JOURNAL_STAGE, dir_fd=dest_fd)
    os.fsync(dest_fd)


def _cleanup_stale_tmp_journaled(dest_fd, dest_dev, mount_id, unlink_file_fn, unlink_journal_fn,
                                 existing_q=None, journal=None):
    if journal is not None and journal.get("phase") == "cleanup_tmp":
        q_name = journal["quarantine_dir"]
        q_ino = journal["quarantine_dir_ino"]
        tmp_ino = journal["tmp_ino"]
        names = set(os.listdir(dest_fd))
        q_fd, q_entries = None, []
        try:
            if q_name in names:
                q_fd, _, q_entries = _open_existing_quarantine_dir(dest_fd, q_name, dest_dev, mount_id, q_ino)
            if len(q_entries) > 1:
                raise PruneError("UNSAFE_ENTRY")
            if len(q_entries) == 1:
                unlink_file_fn(q_fd, q_entries[0], dest_dev, mount_id, expected_ino=tmp_ino,
                               require_nlink_one=True, already_quarantined=True, quarantine_dir_ino=q_ino)
            if PRUNE_JOURNAL_TMP in names:
                if q_fd is None:
                    raise PruneError("INTEGRITY")
                unlink_file_fn(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id, expected_ino=tmp_ino,
                               require_nlink_one=True, quarantine_dir_fd=q_fd, quarantine_dir_ino=q_ino)
            if q_fd is not None:
                os.close(q_fd)
                q_fd = None
                os.rmdir(q_name, dir_fd=dest_fd)
            _unlink_stale_stage_if_present(dest_fd, dest_dev)
            unlink_journal_fn(dest_fd)
            os.fsync(dest_fd)
        finally:
            if q_fd is not None:
                os.close(q_fd)
        return

    q_name, q_fd, q_ino = existing_q if existing_q is not None else (None, None, None)
    try:
        tmp_st = _stat_private_match(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, is_dir=False,
                                     expected_ino=os.stat(PRUNE_JOURNAL_TMP, dir_fd=dest_fd, follow_symlinks=False).st_ino)
        _unlink_stale_stage_if_present(dest_fd, dest_dev)
        if q_fd is None:
            q_name, q_fd, q_ino = open_quarantine_dir(dest_fd, dest_dev, mount_id)
        write_prune_journal(dest_fd, {
            "version": 1, "phase": "cleanup_tmp",
            "quarantine_dir": q_name, "quarantine_dir_ino": q_ino, "tmp_ino": tmp_st.st_ino,
        }, tmp_name=PRUNE_JOURNAL_STAGE)
        unlink_file_fn(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id, expected_ino=tmp_st.st_ino,
                       require_nlink_one=True, quarantine_dir_fd=q_fd, quarantine_dir_ino=q_ino)
        os.close(q_fd)
        q_fd = None
        os.rmdir(q_name, dir_fd=dest_fd)
        unlink_journal_fn(dest_fd)
        os.fsync(dest_fd)
    finally:
        if q_fd is not None:
            os.close(q_fd)


def recover_retiring(guard, *, apply_changes=False, camera_scratch_dirs=None,
                     caller_pins=(), caller_anchors=(), read_pins_fn=None,
                     coordinator=None,
                     scrub_fn, remove_tree_fn, unlink_file_fn, unlink_journal_fn):
    if apply_changes and not camera_scratch_dirs:
        raise PruneError("SCRATCH_INSPECTION_REQUIRED")
    if apply_changes and coordinator is None:
        raise PruneError("ORCHESTRATOR_REQUIRED")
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
    has_stage = PRUNE_JOURNAL_STAGE in names
    q_dirs = {n for n in names if n.startswith(QUARANTINE_DIR_PREFIX)}
    if isinstance(journal, dict) and journal.get("phase") == "cleanup_tmp":
        if retiring_ids or (q_dirs and q_dirs != {journal["quarantine_dir"]}):
            raise PruneError("INTEGRITY")
        if not apply_changes:
            return {
                "ok": True, "dry_run": True, "recover_retiring": True,
                "retiring_points": [], "stale_journal_tmp": True,
                "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }
        coordinator.verify_recovery_authorized(None, None)
        with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
            _cleanup_stale_tmp_journaled(dest_fd, dest_dev, mount_id, unlink_file_fn, unlink_journal_fn, journal=journal)
            if has_stage:
                _unlink_stale_stage_if_present(dest_fd, dest_dev)
        return {
            "ok": True, "dry_run": False, "recover_retiring": True,
            "retiring_points": [], "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
        }

    if journal is None:
        if retiring_ids or len(q_dirs) > 1:
            raise PruneError("INTEGRITY")
        prep_q = None
        if len(q_dirs) == 1:
            q_name = next(iter(q_dirs))
            q_fd, q_ino, q_entries = _open_existing_quarantine_dir(dest_fd, q_name, dest_dev, mount_id)
            if q_entries:
                os.close(q_fd)
                raise PruneError("INTEGRITY")
            prep_q = (q_name, q_fd, q_ino)
        try:
            if not apply_changes:
                return {
                    "ok": True, "dry_run": True, "recover_retiring": True,
                    "retiring_points": [], "stale_journal_tmp": has_tmp,
                    "stale_quarantine_dir": prep_q is not None,
                    "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
                }
            coordinator.verify_recovery_authorized(None, None)
            with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
                if has_stage:
                    _unlink_stale_stage_if_present(dest_fd, dest_dev)
                if has_tmp:
                    q_arg, prep_q = prep_q, None
                    _cleanup_stale_tmp_journaled(dest_fd, dest_dev, mount_id, unlink_file_fn,
                                                 unlink_journal_fn, existing_q=q_arg)
                elif prep_q is not None:
                    os.close(prep_q[1])
                    os.rmdir(prep_q[0], dir_fd=dest_fd)
                    prep_q = None
                    os.fsync(dest_fd)
            return {
                "ok": True, "dry_run": False, "recover_retiring": True,
                "retiring_points": [], "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }
        finally:
            if prep_q is not None:
                os.close(prep_q[1])

    run_id = journal["run_id"]
    allowed_paths = set(journal["allowed_paths"])
    entry_identities = journal["entry_identities"]
    if retiring_ids - {run_id}:
        raise PruneError("INTEGRITY")
    point_name, receipt_name = f"point-{run_id}", f"receipt-{run_id}.json"
    retiring_point = RETIRING_POINT_PREFIX + run_id
    retiring_receipt = RETIRING_RECEIPT_PREFIX + run_id + ".json"
    has_live_point, has_live_receipt = point_name in names, receipt_name in names
    has_ret_point, has_ret_receipt = retiring_point in names, retiring_receipt in names

    q_dir_name = journal.get("quarantine_dir")
    q_dir_ino = journal.get("quarantine_dir_ino")
    if q_dirs and (not q_dir_name or q_dirs != {q_dir_name}):
        raise PruneError("INTEGRITY")
    has_q_dir = bool(q_dir_name and q_dir_name in q_dirs)

    q_dir_fd = None
    quarantined_leaf = None
    quarantined_ino = None
    quarantined_is_receipt = False
    quarantined_rec_obj = None
    quarantined_stat = None
    try:
        if has_q_dir:
            q_dir_fd, _, q_entries = _open_existing_quarantine_dir(dest_fd, q_dir_name, dest_dev, mount_id, q_dir_ino)
            if len(q_entries) > 1:
                raise PruneError("UNSAFE_ENTRY")
            if len(q_entries) == 1:
                quarantined_leaf = q_entries[0]
                try:
                    qst = os.stat(quarantined_leaf, dir_fd=q_dir_fd, follow_symlinks=False)
                except OSError as exc:
                    raise PruneError("UNSAFE_ENTRY") from exc
                if (not stat.S_ISREG(qst.st_mode) or qst.st_uid != os.geteuid()
                        or qst.st_dev != dest_dev or (stat.S_IMODE(qst.st_mode) & 0o077) != 0):
                    raise PruneError("UNSAFE_ENTRY")
                authorized_file_inos = {v["ino"] for v in entry_identities.values() if not v["is_dir"]}
                if qst.st_ino == journal["receipt_ino"]:
                    if stat.S_IMODE(qst.st_mode) != 0o600 or qst.st_nlink != 1:
                        raise PruneError("UNSAFE_ENTRY")
                    try:
                        raw_qrec, _ = read_private_file(q_dir_fd, quarantined_leaf, 65536)
                        qrec = framing.parse_strict_json(raw_qrec)
                    except (OSError, ValueError, framing.FramingError) as exc:
                        raise PruneError("UNSAFE_ENTRY") from exc
                    if (not isinstance(qrec, dict) or qrec.get("run_id") != run_id
                            or qrec.get("manifest_sha256") != journal["manifest_sha256"]):
                        raise PruneError("UNSAFE_ENTRY")
                    quarantined_is_receipt = True
                    quarantined_ino = qst.st_ino
                    quarantined_rec_obj = qrec
                    quarantined_stat = qst
                elif qst.st_ino in authorized_file_inos:
                    quarantined_ino = qst.st_ino
                    quarantined_stat = qst
                else:
                    raise PruneError("UNSAFE_ENTRY")

        has_quarantined = quarantined_leaf is not None
        has_any_ret_receipt = has_ret_receipt or quarantined_is_receipt
        if has_live_point and (has_ret_point or has_quarantined):
            raise PruneError("INTEGRITY")
        if has_live_receipt and has_any_ret_receipt:
            raise PruneError("INTEGRITY")
        if has_ret_receipt and quarantined_is_receipt:
            raise PruneError("INTEGRITY")
        if has_live_point and has_any_ret_receipt:
            raise PruneError("INTEGRITY")

        if has_live_point:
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
            coordinator.verify_recovery_authorized(None, None)
            with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True):
                if has_stage:
                    _unlink_stale_stage_if_present(dest_fd, dest_dev)
                if has_tmp:
                    if q_dir_fd is not None:
                        unlink_file_fn(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id,
                                       require_nlink_one=True, quarantine_dir_fd=q_dir_fd,
                                       quarantine_dir_ino=q_dir_ino)
                    else:
                        _cleanup_stale_tmp_journaled(dest_fd, dest_dev, mount_id, unlink_file_fn, unlink_journal_fn)
                if q_dir_fd is not None:
                    os.close(q_dir_fd)
                    q_dir_fd = None
                if has_q_dir:
                    os.rmdir(q_dir_name, dir_fd=dest_fd)
                unlink_journal_fn(dest_fd)
                os.fsync(dest_fd)
            return {
                "ok": True, "dry_run": False, "recover_retiring": True,
                "retiring_points": [], "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }

        if has_live_receipt and not has_ret_point:
            raise PruneError("INTEGRITY")
        if has_ret_point and not has_live_receipt and not has_any_ret_receipt:
            raise PruneError("INTEGRITY")
        if has_ret_point:
            _stat_private_match(dest_fd, retiring_point, dest_dev, is_dir=True, expected_ino=journal["point_ino"])
            _verify_retiring_tree_subset(
                dest_fd, retiring_point, dest_dev, mount_id, journal["point_ino"],
                allowed_paths, entry_identities, journal["manifest_sha256"])
        live_receipt_stat = None
        retiring_receipt_obj = quarantined_rec_obj if quarantined_is_receipt else None
        retiring_receipt_stat = quarantined_stat if quarantined_is_receipt else None
        for rname, present, is_live in ((receipt_name, has_live_receipt, True),
                                        (retiring_receipt, has_ret_receipt, False)):
            if not present:
                continue
            rst = _stat_private_match(dest_fd, rname, dest_dev, is_dir=False, expected_ino=journal["receipt_ino"])
            raw_rec, _ = read_private_file(dest_fd, rname, 65536)
            rec_obj = framing.parse_strict_json(raw_rec)
            if (not isinstance(rec_obj, dict) or rec_obj.get("run_id") != run_id
                    or rec_obj.get("manifest_sha256") != journal["manifest_sha256"]):
                raise PruneError("INTEGRITY")
            retiring_receipt_obj = rec_obj
            retiring_receipt_stat = rst
            if is_live:
                live_receipt_stat = rst

        file_pins = read_pins_fn(dest_fd) if callable(read_pins_fn) else []
        protected_ids = set(file_pins) | set(caller_pins) | set(caller_anchors)
        if run_id in protected_ids or journal["manifest_sha256"] in protected_ids:
            raise PruneError("PROTECTED_POINT_REFUSED")

        if not apply_changes:
            return {
                "ok": True, "dry_run": True, "recover_retiring": True,
                "retiring_points": [run_id],
                "retiring_manifest_sha256": journal["manifest_sha256"],
                "stale_journal_tmp": has_tmp,
                "quarantined_entry": has_quarantined,
                "recovered_points": [], "reclaimed_bytes": 0, "preserved_shared_links": 0,
            }

        coordinator.verify_recovery_authorized(run_id, journal["manifest_sha256"])
        with HoldCameraScratchLocks(camera_scratch_dirs, hold_locks=True) as scratch_locks:
            inspected = guard.inspect_points()
            if inspected["incomplete_publications"] or any(n.startswith("pending-") for n in os.listdir(dest_fd)):
                raise PruneError("INCOMPLETE_PUBLICATION")
            if inspected["corrupt"] or not inspected["verified"]:
                raise PruneError("INTEGRITY")
            file_pins = read_pins_fn(dest_fd) if callable(read_pins_fn) else []
            protected_ids = set(file_pins) | set(caller_pins) | set(caller_anchors)
            if run_id in protected_ids or journal["manifest_sha256"] in protected_ids:
                raise PruneError("PROTECTED_POINT_REFUSED")
            newest = inspected["verified"][-1]
            newest_order = (newest["published_seq"], newest["published_ns"], newest["inventory_ns"], newest["run_id"])
            if run_id == newest["run_id"]:
                raise PruneError("PROTECTED_POINT_REFUSED")
            if (has_ret_point or has_live_receipt or has_any_ret_receipt) and retiring_receipt_obj is not None:
                retiring_order = _receipt_order_key(retiring_receipt_obj, retiring_receipt_stat, run_id)
                if retiring_order >= newest_order:
                    raise PruneError("PROTECTED_POINT_REFUSED")
            scrub_res = scrub_fn(guard, inspected["verified"])
            if isinstance(scrub_res, tuple):
                surviving_verified, survivor_records = scrub_res
            else:
                surviving_verified, survivor_records = scrub_res, []
            if has_ret_point:
                _verify_retiring_tree_subset(
                    dest_fd, retiring_point, dest_dev, mount_id, journal["point_ino"],
                    allowed_paths, entry_identities, journal["manifest_sha256"])
            scratch_locks.reverify()
            guard.revalidate()
            if any(n.startswith("pending-") for n in os.listdir(dest_fd)):
                raise PruneError("INCOMPLETE_PUBLICATION")
            if survivor_records:
                revalidate_camera_survivors(guard, survivor_records)
            if callable(read_pins_fn):
                fresh_pins = set(read_pins_fn(dest_fd))
                if run_id in fresh_pins or journal["manifest_sha256"] in fresh_pins:
                    raise PruneError("PROTECTED_POINT_REFUSED")
            progress = {"reclaimed_bytes": 0, "preserved_shared_links": 0, "files_unlinked": 0, "retired": True}
            receipt_renamed = False
            mutation_uncertain = False
            created_temp_q = None
            try:
                if has_live_receipt:
                    try:
                        receiver.rename_exclusive(guard.dest_root, receipt_name, retiring_receipt,
                                                  expected_parent_key=guard.dest_key,
                                                  expected_obj_key=receiver.object_key(live_receipt_stat))
                        receipt_renamed = True
                        has_ret_receipt = True
                    except Exception:
                        try:
                            cur_names = set(os.listdir(dest_fd))
                            if retiring_receipt in cur_names:
                                rst_after = os.stat(retiring_receipt, dir_fd=dest_fd, follow_symlinks=False)
                                if rst_after.st_ino == journal["receipt_ino"]:
                                    receipt_renamed = True
                                else:
                                    mutation_uncertain = True
                            elif receipt_name not in cur_names:
                                receipt_renamed = True
                                mutation_uncertain = True
                        except OSError:
                            mutation_uncertain = True
                        raise
                coordinator.verify_recovery_authorized(run_id, journal["manifest_sha256"])
                if has_quarantined:
                    unlink_file_fn(q_dir_fd, quarantined_leaf, dest_dev, mount_id,
                                   expected_ino=quarantined_ino, require_nlink_one=quarantined_is_receipt,
                                   progress=progress, already_quarantined=True, quarantine_dir_ino=q_dir_ino)
                active_qfd = q_dir_fd
                active_qino = q_dir_ino
                if active_qfd is None and (has_ret_point or has_ret_receipt or has_tmp):
                    if has_stage:
                        _unlink_stale_stage_if_present(dest_fd, dest_dev)
                    created_temp_q, q_dir_fd, active_qino = open_quarantine_dir(dest_fd, dest_dev, mount_id)
                    active_qfd = q_dir_fd
                    updated_journal = dict(journal)
                    updated_journal["quarantine_dir"] = created_temp_q
                    updated_journal["quarantine_dir_ino"] = active_qino
                    write_prune_journal(dest_fd, updated_journal,
                                        tmp_name=PRUNE_JOURNAL_STAGE if has_tmp else PRUNE_JOURNAL_TMP)
                    journal = updated_journal
                    q_dir_name = created_temp_q
                    has_q_dir = True
                if has_ret_point:
                    remove_tree_fn(dest_fd, retiring_point, dest_dev, mount_id, guard,
                                   expected_root_ino=journal["point_ino"],
                                   allowed_paths=allowed_paths, entry_identities=entry_identities,
                                   progress=progress, quarantine_dir_fd=active_qfd,
                                   quarantine_dir_ino=active_qino)
                if has_ret_receipt:
                    unlink_file_fn(dest_fd, retiring_receipt, dest_dev, mount_id,
                                   expected_ino=journal["receipt_ino"], require_nlink_one=True,
                                   progress=progress, quarantine_dir_fd=active_qfd,
                                   quarantine_dir_ino=active_qino)
                if has_tmp:
                    unlink_file_fn(dest_fd, PRUNE_JOURNAL_TMP, dest_dev, mount_id,
                                   require_nlink_one=True, quarantine_dir_fd=active_qfd,
                                   quarantine_dir_ino=active_qino)
                if q_dir_fd is not None:
                    os.close(q_dir_fd)
                    q_dir_fd = None
                if has_q_dir:
                    os.rmdir(q_dir_name, dir_fd=dest_fd)
                if has_stage:
                    _unlink_stale_stage_if_present(dest_fd, dest_dev)
                os.fsync(dest_fd)
                unlink_journal_fn(dest_fd)
            except Exception as exc:
                code = getattr(exc, "code", None)
                if not isinstance(code, str):
                    code = map_os_error(exc) if isinstance(exc, OSError) else "PRUNE_IO_FAILED"
                mutated = bool(receipt_renamed or mutation_uncertain or progress["files_unlinked"] > 0)
                failed_entry = {
                    "run_id": run_id,
                    "manifest_sha256": journal["manifest_sha256"],
                    "error_code": code,
                    "retired": True,
                    "files_unlinked": progress["files_unlinked"],
                }
                if mutation_uncertain:
                    failed_entry["mutation_uncertain"] = True
                partial = {
                    "ok": False, "dry_run": False, "recover_retiring": True,
                    "partial": True, "mutated": mutated,
                    "automatic_deletion_enabled": False, "error_code": code,
                    "surviving_points_verified": surviving_verified,
                    "retiring_points": [run_id],
                    "recovered_points": [],
                    "deleted_points": [],
                    "failed_points": [failed_entry],
                    "preserved_points": [],
                    "reclaimed_bytes": progress["reclaimed_bytes"],
                    "preserved_shared_links": progress["preserved_shared_links"],
                }
                if mutation_uncertain:
                    partial["mutation_uncertain"] = True
                raise PruneError(code, partial_result=partial) from exc
        return {
            "ok": True, "dry_run": False, "recover_retiring": True,
            "surviving_points_verified": surviving_verified,
            "retiring_points": [run_id],
            "recovered_points": [{"run_id": run_id, "reclaimed_bytes": progress["reclaimed_bytes"],
                                  "preserved_shared_links": progress["preserved_shared_links"]}],
            "reclaimed_bytes": progress["reclaimed_bytes"],
            "preserved_shared_links": progress["preserved_shared_links"],
        }
    finally:
        if q_dir_fd is not None:
            os.close(q_dir_fd)


class AuditCoordinatorBinding:
    """Verifies inherited audit run-lock FD and durable pre-mutation checkpoint in retention-audit.json."""

    def __init__(self, audit_dir, apply_id, run_lock_fd, dest_dev_ino):
        if (not isinstance(apply_id, str) or not _UUID_RE.fullmatch(apply_id)
                or not isinstance(audit_dir, str) or not audit_dir or "\x00" in audit_dir
                or not os.path.isabs(audit_dir) or os.path.normpath(audit_dir) != audit_dir
                or isinstance(run_lock_fd, bool) or not isinstance(run_lock_fd, int)
                or run_lock_fd < 3):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        self._audit_dir = audit_dir
        self._apply_id = apply_id
        self._run_lock_fd = run_lock_fd
        self._dest_dev_ino = dest_dev_ino
        self._lock_leaf = f".retention-apply-{apply_id}.lock"
        self._audit_fd = None
        self._dev = None
        self._identity = None

    def __enter__(self):
        try:
            self._audit_fd = open_private_dir_path(self._audit_dir)
            st = os.fstat(self._audit_fd)
            if (stat.S_IMODE(st.st_mode) != 0o700 or st.st_uid != os.geteuid()
                    or (st.st_dev, st.st_ino) == self._dest_dev_ino):
                raise PruneError("ORCHESTRATOR_REQUIRED")
            self._dev = st.st_dev
            self._identity = {
                "dev": str(st.st_dev), "ino": str(st.st_ino),
                "uid": int(st.st_uid), "mode": stat.S_IMODE(st.st_mode),
            }
            self.assert_run_lock_held()
            return self
        except BaseException:
            self.close()
            raise

    def assert_run_lock_held(self):
        try:
            st = os.fstat(self._audit_fd)
            cur = {
                "dev": str(st.st_dev), "ino": str(st.st_ino),
                "uid": int(st.st_uid), "mode": stat.S_IMODE(st.st_mode),
            }
            if (cur != self._identity
                    or os.path.realpath(f"/proc/self/fd/{self._audit_fd}") != self._audit_dir):
                raise PruneError("ORCHESTRATOR_REQUIRED")
            lst = os.stat(self._lock_leaf, dir_fd=self._audit_fd, follow_symlinks=False)
            fst = os.fstat(self._run_lock_fd)
            if (not stat.S_ISREG(fst.st_mode) or fst.st_uid != os.geteuid()
                    or stat.S_IMODE(fst.st_mode) != 0o600 or fst.st_nlink != 1
                    or fst.st_dev != self._dev or lst.st_dev != self._dev
                    or fst.st_ino != lst.st_ino):
                raise PruneError("ORCHESTRATOR_REQUIRED")
            probe_fd = os.open(self._lock_leaf, _FILE_FLAGS, dir_fd=self._audit_fd)
            try:
                try:
                    fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return
                try:
                    fcntl.flock(probe_fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                raise PruneError("ORCHESTRATOR_REQUIRED")
            finally:
                os.close(probe_fd)
        except PruneError:
            raise
        except OSError as exc:
            raise PruneError("ORCHESTRATOR_REQUIRED") from exc

    def verify_point_authorized(self, run_id, manifest_sha256):
        self.assert_run_lock_held()
        try:
            raw, _ = read_private_file(self._audit_fd, AUDIT_LEDGER_FILENAME, MAX_AUDIT_LEDGER_BYTES)
            ledger = framing.parse_strict_json(raw)
        except (OSError, ValueError, framing.FramingError) as exc:
            raise PruneError("ORCHESTRATOR_REQUIRED") from exc
        if (not isinstance(ledger, dict) or ledger.get("version") != 1
                or ledger.get("root_identity") != self._identity
                or not isinstance(ledger.get("records"), list)):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        record = next((r for r in ledger["records"]
                       if isinstance(r, dict) and r.get("apply_id") == self._apply_id), None)
        if not record or record.get("status") != "in_progress":
            raise PruneError("ORCHESTRATOR_REQUIRED")
        scopes = record.get("scopes")
        if not isinstance(scopes, list):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        for scope in scopes:
            if not isinstance(scope, dict) or scope.get("category") != "raw_camera_media":
                continue
            pending = scope.get("pending_point")
            planned = scope.get("planned_candidates")
            if (isinstance(pending, dict)
                    and pending.get("point_id") == run_id
                    and pending.get("manifest_sha256") == manifest_sha256
                    and isinstance(planned, list)
                    and any(isinstance(c, dict)
                            and c.get("point_id") == run_id
                            and c.get("manifest_sha256") == manifest_sha256
                            for c in planned)):
                return
        raise PruneError("ORCHESTRATOR_REQUIRED")

    def verify_recovery_authorized(self, run_id, manifest_sha256):
        self.assert_run_lock_held()
        try:
            raw, _ = read_private_file(self._audit_fd, AUDIT_LEDGER_FILENAME, MAX_AUDIT_LEDGER_BYTES)
            ledger = framing.parse_strict_json(raw)
        except (OSError, ValueError, framing.FramingError) as exc:
            raise PruneError("ORCHESTRATOR_REQUIRED") from exc
        if (not isinstance(ledger, dict) or ledger.get("version") != 1
                or ledger.get("root_identity") != self._identity
                or not isinstance(ledger.get("records"), list)):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        record = next((r for r in ledger["records"]
                       if isinstance(r, dict) and r.get("apply_id") == self._apply_id), None)
        if not record or record.get("status") != "in_progress":
            raise PruneError("ORCHESTRATOR_REQUIRED")
        scopes = record.get("scopes")
        if not isinstance(scopes, list):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        for scope in scopes:
            if not isinstance(scope, dict) or scope.get("category") != "raw_camera_media":
                continue
            if run_id is None:
                return
            pending = scope.get("pending_point")
            if (isinstance(pending, dict)
                    and pending.get("point_id") == run_id
                    and pending.get("manifest_sha256") == manifest_sha256):
                return
        raise PruneError("ORCHESTRATOR_REQUIRED")

    def close(self):
        if self._audit_fd is not None:
            try:
                os.close(self._audit_fd)
            finally:
                self._audit_fd = None

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False
