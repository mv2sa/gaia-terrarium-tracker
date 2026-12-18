"""Descriptor-pinned admission and accounting for raw camera backup destinations."""

import ctypes
import errno
import fcntl
import hashlib
import json
import os
import posixpath
import re
import stat
import time

from . import camera_contract

DEFAULT_MIN_FREE_BYTES = 32 * 2**30
DEFAULT_MIN_FREE_INODES = 25000
LOCK_FILENAME = ".c13-backup.lock"
PRUNE_JOURNAL_FILENAME = ".c15-prune-journal.json"
QUARANTINE_DIR_PREFIX = ".c15-q-"
QUARANTINE_DIR_RE = re.compile(r"^\.c15-q-[0-9a-f]{32}\.d$")
VERIFIED_RECEIPT_STATUSES = frozenset({
    "VERIFIED_AS_FOUND", "VERIFIED_INCREMENTAL_POINT", "VERIFIED_RAW_CAMERA_POINT"
})
RUN_ID_RE = re.compile(r"^[0-9a-f]{32}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_WITNESS_KEYS = {"mount_point", "root", "fs_type", "source", "major_minor"}


def _strict_json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result
    def reject(value):
        raise ValueError("invalid constant")
    return json.loads(data, object_pairs_hook=pairs, parse_constant=reject)


MAX_PRUNE_JOURNAL_BYTES = 32 * 1024 * 1024
MAX_PRUNE_JOURNAL_PATHS = 500000


def _valid_journal_rel_path(value):
    if not isinstance(value, str) or not value or "\\" in value or value.startswith("/"):
        return False
    if value in ("expected.json", "source-index.json", "frames"):
        return True
    if not value.startswith("frames/"):
        return False
    rel = value[len("frames/"):]
    parts = rel.split("/")
    if not (1 <= len(parts) <= 4) or any(part in ("", ".", "..") or camera_contract._unsafe(part) for part in parts):
        return False
    if len(parts) == 1:
        return camera_contract._digits(parts[0], 4)
    if len(parts) == 2:
        return camera_contract._digits(parts[0], 4) and camera_contract._digits(parts[1], 2)
    if len(parts) == 3:
        return camera_contract.is_valid_date_parts(parts[0], parts[1], parts[2])
    try:
        camera_contract.validate_relative_frame_path(rel)
        return True
    except camera_contract.ContractError:
        return False


def read_prune_journal(dest_fd):
    """Read and strictly validate an in-progress C15 prune retirement journal if present."""
    try:
        raw = DestinationGuard._read_private(dest_fd, PRUNE_JOURNAL_FILENAME, MAX_PRUNE_JOURNAL_BYTES)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return "INVALID"
    try:
        obj = _strict_json(raw)
    except (ValueError, UnicodeError):
        return "INVALID"
    if not isinstance(obj, dict) or type(obj.get("version")) is not int or obj["version"] != 1:
        return "INVALID"
    if obj.get("phase") == "cleanup_tmp":
        if (set(obj) != {"version", "phase", "quarantine_dir", "quarantine_dir_ino", "tmp_ino"}
                or not isinstance(obj["quarantine_dir"], str)
                or not QUARANTINE_DIR_RE.fullmatch(obj["quarantine_dir"])
                or type(obj["quarantine_dir_ino"]) is not int or obj["quarantine_dir_ino"] < 0
                or type(obj["tmp_ino"]) is not int or obj["tmp_ino"] < 0):
            return "INVALID"
        return obj
    base_keys = {"version", "run_id", "manifest_sha256", "point_ino",
                 "receipt_ino", "phase", "allowed_paths", "entry_identities"}
    q_keys = {"quarantine_dir", "quarantine_dir_ino"}
    if ((set(obj) != base_keys and set(obj) != (base_keys | q_keys))
            or not isinstance(obj["run_id"], str) or not RUN_ID_RE.fullmatch(obj["run_id"])
            or not isinstance(obj["manifest_sha256"], str)
            or not SHA256_RE.fullmatch(obj["manifest_sha256"])
            or type(obj["point_ino"]) is not int or obj["point_ino"] < 0
            or type(obj["receipt_ino"]) is not int or obj["receipt_ino"] < 0
            or obj["phase"] != "retiring"
            or not isinstance(obj["allowed_paths"], list)
            or len(obj["allowed_paths"]) > MAX_PRUNE_JOURNAL_PATHS
            or not isinstance(obj["entry_identities"], dict)
            or len(obj["entry_identities"]) != len(obj["allowed_paths"])):
        return "INVALID"
    if "quarantine_dir" in obj:
        if (not isinstance(obj["quarantine_dir"], str)
                or not QUARANTINE_DIR_RE.fullmatch(obj["quarantine_dir"])
                or type(obj["quarantine_dir_ino"]) is not int or obj["quarantine_dir_ino"] < 0):
            return "INVALID"
    seen = set()
    identities = obj["entry_identities"]
    for rel in obj["allowed_paths"]:
        if not _valid_journal_rel_path(rel) or rel in seen or rel not in identities:
            return "INVALID"
        ident = identities[rel]
        if (not isinstance(ident, dict) or set(ident) != {"ino", "is_dir"}
                or type(ident["ino"]) is not int or ident["ino"] < 0
                or type(ident["is_dir"]) is not bool):
            return "INVALID"
        seen.add(rel)
    if "expected.json" not in seen or "frames" not in seen:
        return "INVALID"
    return obj


class AdmissionError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def fd_mount_id(fd: int) -> int:
    try:
        with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as stream:
            for line in stream:
                match = re.fullmatch(r"mnt_id:\t([0-9]+)\n?", line)
                if match:
                    return int(match.group(1))
    except (OSError, UnicodeError):
        pass
    raise AdmissionError("MOUNT_ID_UNAVAILABLE")


def unescape_mountinfo(token: str) -> str:
    data = bytearray()
    i = 0
    while i < len(token):
        if token[i] == "\\":
            if not re.fullmatch(r"[0-7]{3}", token[i + 1:i + 4]):
                raise ValueError("invalid mountinfo escape")
            value = int(token[i + 1:i + 4], 8)
            if value > 255:
                raise ValueError("invalid mountinfo byte")
            data.append(value)
            i += 4
        else:
            data.extend(token[i].encode("utf-8", "surrogateescape"))
            i += 1
    return data.decode("utf-8", "surrogateescape")


def parse_mountinfo_line(line: str) -> dict | None:
    try:
        fields = line.strip().split()
        sep = fields.index("-")
        if sep < 6 or len(fields) != sep + 4:
            return None
        if not fields[0].isdigit() or not fields[1].isdigit():
            return None
        if not re.fullmatch(r"[0-9]+:[0-9]+", fields[2]):
            return None
        return {
            "mount_id": int(fields[0]), "major_minor": fields[2],
            "root": unescape_mountinfo(fields[3]),
            "mount_point": unescape_mountinfo(fields[4]),
            "fs_type": unescape_mountinfo(fields[sep + 1]),
            "source": unescape_mountinfo(fields[sep + 2]),
        }
    except (ValueError, IndexError, UnicodeError):
        return None


def find_mount_for_fd(fd: int, *, mountinfo_path: str = "/proc/self/mountinfo") -> dict:
    mount_id = fd_mount_id(fd)
    try:
        with open(mountinfo_path, encoding="utf-8", errors="surrogateescape") as stream:
            matches = [entry for line in stream if (entry := parse_mountinfo_line(line))
                       and entry["mount_id"] == mount_id]
        if len(matches) == 1:
            return matches[0]
    except OSError:
        pass
    raise AdmissionError("MOUNT_WITNESS_UNAVAILABLE")


def mount_relative_path(path_str, *, mountinfo_path="/proc/self/mountinfo"):
    fd = os.open(path_str, _DIR_FLAGS)
    try:
        info = find_mount_for_fd(fd, mountinfo_path=mountinfo_path)
        relative = os.path.relpath(path_str, info["mount_point"])
        return info["major_minor"], posixpath.normpath(posixpath.join(info["root"], relative))
    finally:
        os.close(fd)


def verify_mount_witness(fd: int, witness: dict, *,
                         mountinfo_path: str = "/proc/self/mountinfo") -> dict:
    if (not isinstance(witness, dict) or set(witness) != _WITNESS_KEYS
            or any(not isinstance(v, str) or not v for v in witness.values())):
        raise AdmissionError("MOUNT_WITNESS_MISMATCH")
    info = find_mount_for_fd(fd, mountinfo_path=mountinfo_path)
    if any(info[key] != witness[key] for key in _WITNESS_KEYS):
        raise AdmissionError("MOUNT_WITNESS_MISMATCH")
    return info


def _quotactl(command, source, ident, data):
    libc = ctypes.CDLL(None, use_errno=True)
    rc = libc.quotactl(command, os.fsencode(source), ident, data)
    return rc, ctypes.get_errno() if rc else 0


class DestinationGuard:
    _quotactl = staticmethod(_quotactl)

    def __init__(self, dest_root, *, min_free_bytes=DEFAULT_MIN_FREE_BYTES,
                 min_free_inodes=DEFAULT_MIN_FREE_INODES, max_allocated_bytes=None,
                 deadline=None, mount_witness=None, check_quota=False,
                 allow_unknown_quota=False, require_private_root=True, lock=True):
        path = os.fspath(dest_root)
        if (not isinstance(path, str) or not os.path.isabs(path)
                or os.path.normpath(path) != path or os.path.realpath(path) != path):
            raise AdmissionError("INVALID_DESTINATION")
        for value in (min_free_bytes, min_free_inodes, max_allocated_bytes):
            if value is not None and (not isinstance(value, int) or isinstance(value, bool)
                                      or value < 0):
                raise ValueError("invalid allocation limit")
        if min_free_bytes is None or min_free_inodes is None:
            raise ValueError("minimum limits are required")
        if deadline is not None and (isinstance(deadline, bool)
                                     or not isinstance(deadline, (int, float))
                                     or not float("-inf") < deadline < float("inf")):
            raise ValueError("invalid deadline")
        self.dest_root = path
        self.min_free_bytes, self.min_free_inodes = min_free_bytes, min_free_inodes
        self.max_allocated_bytes, self.deadline = max_allocated_bytes, deadline
        self.mount_witness = mount_witness
        self._check_quota, self.allow_unknown_quota = check_quota, allow_unknown_quota
        self.require_private_root = require_private_root
        if lock not in (True, False, "shared", "exclusive"):
            raise ValueError("invalid lock mode")
        self.acquire_lock = lock
        self.stats = {"observed_bytes": 0, "peak_upper_bytes": 0,
                      "minimum_free_bytes": None, "unique_inodes": 0, "pending_dirs": []}
        self.mount_info = None
        self.dest_key = None
        self._dest_fd = self._lock_fd = None
        self._upper = 0
        self._last_revalidate = self._last_space = 0.0

    def _walk_root(self):
        fd = os.open("/", _DIR_FLAGS)
        try:
            parts = self.dest_root.strip("/").split("/") if self.dest_root != "/" else []
            paths = ["/"] + ["/" + "/".join(parts[:i]) for i in range(1, len(parts) + 1)]
            for i, path in enumerate(paths):
                if i:
                    new_fd = os.open(parts[i - 1], _DIR_FLAGS, dir_fd=fd)
                    os.close(fd)
                    fd = new_fd
                st = os.fstat(fd)
                is_root = i == len(paths) - 1
                if is_root and self.require_private_root:
                    safe = st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o700
                else:
                    sticky = (path in ("/tmp", "/var/tmp") and st.st_uid == 0
                              and bool(st.st_mode & stat.S_ISVTX))
                    safe = st.st_uid in (0, os.geteuid()) and (
                        not st.st_mode & 0o022 or sticky)
                if not safe:
                    raise AdmissionError("UNSAFE_DESTINATION")
            return fd
        except BaseException:
            os.close(fd)
            raise

    def open(self):
        if self._dest_fd is not None:
            raise AdmissionError("DESTINATION_BUSY")
        try:
            self._dest_fd = self._walk_root()
            st = os.fstat(self._dest_fd)
            self._dest_key = (st.st_dev, st.st_ino, st.st_uid, st.st_mode)
            self.dest_key = self._dest_key
            self._mount_id = fd_mount_id(self._dest_fd)
            if self.mount_witness is not None:
                self.mount_info = verify_mount_witness(self._dest_fd, self.mount_witness)
            if self.acquire_lock == "shared":
                try:
                    fcntl.flock(self._dest_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise AdmissionError("DESTINATION_BUSY") from exc
            elif self.acquire_lock:
                if self.acquire_lock == "exclusive":
                    try:
                        fcntl.flock(self._dest_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError as exc:
                        raise AdmissionError("DESTINATION_BUSY") from exc
                self._lock_fd = os.open(LOCK_FILENAME, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW
                                        | os.O_CLOEXEC | os.O_NONBLOCK, 0o600,
                                        dir_fd=self._dest_fd)
                st = os.fstat(self._lock_fd)
                if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                        or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1):
                    raise AdmissionError("UNSAFE_LOCK")
                try:
                    fcntl.flock(self._lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise AdmissionError("DESTINATION_BUSY") from exc
                payload = json.dumps({"pid": os.getpid(), "acquired_ns": time.time_ns()}).encode()
                os.ftruncate(self._lock_fd, 0)
                os.lseek(self._lock_fd, 0, os.SEEK_SET)
                if os.write(self._lock_fd, payload) != len(payload):
                    raise OSError("short lock write")
                os.fsync(self._lock_fd)
            return self
        except BaseException:
            self.close()
            raise

    __enter__ = open

    def close(self):
        for name in ("_lock_fd", "_dest_fd"):
            fd = getattr(self, name)
            if fd is not None:
                setattr(self, name, None)
                os.close(fd)

    def __exit__(self, *args):
        self.close()

    def _deadline(self):
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise AdmissionError("DEADLINE_EXCEEDED")

    def revalidate(self):
        self._deadline()
        fd = None
        try:
            fd = self._walk_root()
            st = os.fstat(fd)
            if ((st.st_dev, st.st_ino, st.st_uid, st.st_mode) != self._dest_key
                    or fd_mount_id(fd) != self._mount_id
                    or fd_mount_id(self._dest_fd) != self._mount_id):
                raise AdmissionError("DESTINATION_CHANGED")
            if self.mount_witness is not None:
                verify_mount_witness(fd, self.mount_witness)
        except (OSError, AdmissionError) as exc:
            raise AdmissionError("DESTINATION_CHANGED") from exc
        finally:
            if fd is not None:
                os.close(fd)
        self._last_revalidate = time.monotonic()

    def check_quota(self):
        if not self._check_quota:
            return
        try:
            info = self.mount_info or find_mount_for_fd(self._dest_fd)
            self.mount_info = info
            source = info["source"]
            if not source.startswith("/dev/"):
                raise AdmissionError("QUOTA_UNKNOWN")
            for kind in (0, 1, 2):
                result = ctypes.c_uint()
                rc, error = self._quotactl((0x800004 << 8) | kind, source, 0,
                                            ctypes.byref(result))
                if rc == 0:
                    raise AdmissionError("QUOTA_ACTIVE")
                if error != errno.ESRCH:
                    raise AdmissionError("QUOTA_UNKNOWN")
        except (OSError, AdmissionError) as exc:
            if isinstance(exc, AdmissionError) and exc.code == "QUOTA_ACTIVE":
                raise
            if not self.allow_unknown_quota:
                raise AdmissionError("QUOTA_UNKNOWN") from exc

    def scan_usage(self):
        seen = set()
        pending = []
        total = 0

        def visit(fd, top=False):
            nonlocal total
            for name in os.listdir(fd):
                st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if (st.st_uid != os.geteuid() or st.st_dev != self._dest_key[0]
                        or not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode))):
                    raise AdmissionError("UNSAFE_ENTRY")
                flags = _DIR_FLAGS if stat.S_ISDIR(st.st_mode) else _FILE_FLAGS
                child = os.open(name, flags, dir_fd=fd)
                try:
                    actual = os.fstat(child)
                    if (actual.st_dev, actual.st_ino, actual.st_mode, actual.st_uid) != (
                            st.st_dev, st.st_ino, st.st_mode, st.st_uid):
                        raise AdmissionError("UNSAFE_ENTRY")
                    key = (st.st_dev, st.st_ino)
                    if key not in seen:
                        seen.add(key)
                        total += st.st_blocks * 512
                        if stat.S_ISDIR(st.st_mode):
                            if top and name.startswith("pending-"):
                                pending.append(name)
                            visit(child)
                finally:
                    os.close(child)
        visit(self._dest_fd, True)
        self._upper = max(self._upper, total)
        self.stats.update(observed_bytes=total, unique_inodes=len(seen),
                          pending_dirs=sorted(pending), peak_upper_bytes=self._upper)
        return self.stats

    def check_space(self, additional_bytes=0, additional_inodes=0):
        if any(type(value) is not int or value < 0
               for value in (additional_bytes, additional_inodes)):
            raise ValueError("invalid additional space")
        st = os.fstatvfs(self._dest_fd)
        available = st.f_bavail * st.f_frsize
        previous = self.stats["minimum_free_bytes"]
        self.stats["minimum_free_bytes"] = available if previous is None else min(previous, available)
        if available < self.min_free_bytes + additional_bytes:
            raise AdmissionError("INSUFFICIENT_SPACE")
        if st.f_favail < self.min_free_inodes + additional_inodes:
            raise AdmissionError("INSUFFICIENT_INODES")
        self._last_space = time.monotonic()

    def charge(self, n=0):
        if not isinstance(n, int) or isinstance(n, bool) or n < 0:
            raise ValueError("invalid charge")
        self._deadline()
        now = time.monotonic()
        if now - self._last_revalidate >= 0.25:
            self.revalidate()
        if n:
            unit = os.fstatvfs(self._dest_fd).f_frsize or 4096
            amount = ((n + unit - 1) // unit) * unit + unit
            if self.max_allocated_bytes is not None and self._upper + amount > self.max_allocated_bytes:
                raise AdmissionError("ALLOCATION_CAP")
            self.check_space(amount, additional_inodes=1)
            self._upper += amount
            self.stats["peak_upper_bytes"] = max(self.stats["peak_upper_bytes"], self._upper)

    @staticmethod
    def _read_private(fd, name, limit=None):
        child = os.open(name, _FILE_FLAGS, dir_fd=fd)
        try:
            st = os.fstat(child)
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                    or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                    or (limit is not None and st.st_size > limit)):
                raise ValueError("unsafe file")
            chunks = []
            while True:
                chunk = os.read(child, 65536)
                if not chunk:
                    break
                chunks.append(chunk)
                if limit is not None and sum(map(len, chunks)) > limit:
                    raise ValueError("oversized file")
            return b"".join(chunks)
        finally:
            os.close(child)

    def _is_empty_prepared_quarantine_dir(self, q_name):
        if not QUARANTINE_DIR_RE.fullmatch(q_name):
            return False
        qfd = None
        try:
            qfd = os.open(q_name, _DIR_FLAGS, dir_fd=self._dest_fd)
            qdst = os.fstat(qfd)
            if (not stat.S_ISDIR(qdst.st_mode) or qdst.st_uid != os.geteuid()
                    or qdst.st_dev != self._dest_key[0] or stat.S_IMODE(qdst.st_mode) != 0o700
                    or qdst.st_nlink not in (1, 2)):
                return False
            return len(os.listdir(qfd)) == 0
        except OSError:
            return False
        finally:
            if qfd is not None:
                os.close(qfd)

    def _validate_cleanup_tmp_quarantine(self, journal, q_dirs):
        q_name = journal.get("quarantine_dir")
        if not q_dirs:
            return True
        if q_dirs != {q_name}:
            return False
        qfd = None
        try:
            qfd = os.open(q_name, _DIR_FLAGS, dir_fd=self._dest_fd)
            qdst = os.fstat(qfd)
            if (not stat.S_ISDIR(qdst.st_mode) or qdst.st_uid != os.geteuid()
                    or qdst.st_dev != self._dest_key[0] or stat.S_IMODE(qdst.st_mode) != 0o700
                    or qdst.st_nlink not in (1, 2) or qdst.st_ino != journal["quarantine_dir_ino"]):
                return False
            entries = os.listdir(qfd)
            if not entries:
                return True
            if len(entries) != 1:
                return False
            qst = os.stat(entries[0], dir_fd=qfd, follow_symlinks=False)
            return bool(stat.S_ISREG(qst.st_mode) and qst.st_uid == os.geteuid()
                        and qst.st_dev == self._dest_key[0] and stat.S_IMODE(qst.st_mode) == 0o600
                        and qst.st_nlink == 1 and qst.st_ino == journal["tmp_ino"])
        except OSError:
            return False
        finally:
            if qfd is not None:
                os.close(qfd)

    def _has_absent_source_leaf(self, ret_point_name, journal, target_ino):
        rel_paths = [
            rel for rel, ident in (journal.get("entry_identities") or {}).items()
            if isinstance(ident, dict) and not ident.get("is_dir") and ident.get("ino") == target_ino
        ]
        if not rel_paths:
            return False
        root_fd = None
        try:
            root_fd = os.open(ret_point_name, _DIR_FLAGS, dir_fd=self._dest_fd)
            rst = os.fstat(root_fd)
            if (rst.st_uid != os.geteuid() or rst.st_dev != self._dest_key[0]
                    or stat.S_IMODE(rst.st_mode) != 0o700 or rst.st_ino != journal["point_ino"]):
                return False
            for rel in rel_paths:
                parts = rel.split("/")
                cur_fd = root_fd
                opened = []
                try:
                    missing = False
                    for seg in parts[:-1]:
                        try:
                            nxt = os.open(seg, _DIR_FLAGS, dir_fd=cur_fd)
                        except FileNotFoundError:
                            missing = True
                            break
                        opened.append(nxt)
                        cur_fd = nxt
                    if missing:
                        return True
                    try:
                        os.stat(parts[-1], dir_fd=cur_fd, follow_symlinks=False)
                    except FileNotFoundError:
                        return True
                finally:
                    for fd in reversed(opened):
                        os.close(fd)
            return False
        except OSError:
            return False
        finally:
            if root_fd is not None:
                os.close(root_fd)

    def _inspect_quarantine_dir(self, journal, q_dirs):
        if not q_dirs:
            return None, None
        q_name = journal.get("quarantine_dir")
        q_ino = journal.get("quarantine_dir_ino")
        if not q_name or q_dirs != {q_name}:
            if (len(q_dirs) == 1 and (not q_name or q_name not in q_dirs)
                    and self._is_empty_prepared_quarantine_dir(next(iter(q_dirs)))):
                return "EMPTY", None
            return "INVALID", None
        qfd = None
        try:
            qfd = os.open(q_name, _DIR_FLAGS, dir_fd=self._dest_fd)
            qdst = os.fstat(qfd)
            if (not stat.S_ISDIR(qdst.st_mode) or qdst.st_uid != os.geteuid()
                    or qdst.st_dev != self._dest_key[0] or stat.S_IMODE(qdst.st_mode) != 0o700
                    or qdst.st_nlink not in (1, 2) or qdst.st_ino != q_ino):
                return "INVALID", None
            entries = os.listdir(qfd)
            if not entries:
                return "EMPTY", None
            if len(entries) != 1:
                return "INVALID", None
            entry = entries[0]
            qst = os.stat(entry, dir_fd=qfd, follow_symlinks=False)
            if (not stat.S_ISREG(qst.st_mode) or qst.st_uid != os.geteuid()
                    or qst.st_dev != self._dest_key[0] or (stat.S_IMODE(qst.st_mode) & 0o077) != 0):
                return "INVALID", None
            if qst.st_ino == journal["receipt_ino"]:
                if stat.S_IMODE(qst.st_mode) != 0o600 or qst.st_nlink != 1:
                    return "INVALID", None
                rec = _strict_json(self._read_private(qfd, entry, 65536))
                if (not isinstance(rec, dict) or rec.get("run_id") != journal["run_id"]
                        or rec.get("manifest_sha256") != journal["manifest_sha256"]):
                    return "INVALID", None
                return "RECEIPT", qst.st_ino
            file_inos = {v["ino"] for v in journal.get("entry_identities", {}).values() if not v["is_dir"]}
            return ("FILE", qst.st_ino) if qst.st_ino in file_inos else ("INVALID", None)
        except (OSError, ValueError, TypeError, UnicodeError):
            return "INVALID", None
        finally:
            if qfd is not None:
                os.close(qfd)

    def _validate_retiring_state(self, run_id, names, journal):
        if not isinstance(journal, dict) or journal.get("run_id") != run_id:
            return False
        point_name = f"point-{run_id}"
        receipt_name = f"receipt-{run_id}.json"
        ret_point = f"retiring-point-{run_id}"
        ret_receipt = f"retiring-receipt-{run_id}.json"
        has_live_point, has_live_receipt = point_name in names, receipt_name in names
        has_ret_point, has_ret_receipt = ret_point in names, ret_receipt in names
        q_dirs = {n for n in names if n.startswith(QUARANTINE_DIR_PREFIX)}
        q_kind, q_ino = self._inspect_quarantine_dir(journal, q_dirs)
        if q_kind == "INVALID":
            return False
        has_any_ret_receipt = has_ret_receipt or q_kind == "RECEIPT"
        if has_live_point:
            if not (has_live_receipt and not has_ret_point and not has_any_ret_receipt and q_kind in (None, "EMPTY")):
                return False
        else:
            if has_live_receipt and has_any_ret_receipt:
                return False
            if has_ret_receipt and q_kind == "RECEIPT":
                return False
            if has_live_receipt and not has_ret_point:
                return False
            if has_ret_point and not has_live_receipt and not has_any_ret_receipt:
                return False
            if q_kind == "FILE":
                if not (has_ret_point and has_ret_receipt and not has_live_receipt):
                    return False
                if not self._has_absent_source_leaf(ret_point, journal, q_ino):
                    return False
            if q_kind == "RECEIPT" and has_ret_point:
                return False
            if not has_ret_point and not has_any_ret_receipt and q_kind != "EMPTY":
                return False
        try:
            if has_live_point:
                live_info = self.validate_live_point(run_id, pending=False)
                if live_info["manifest_sha256"] != journal["manifest_sha256"]:
                    return False
            for pname, present in ((point_name, has_live_point), (ret_point, has_ret_point)):
                if not present:
                    continue
                pst = os.stat(pname, dir_fd=self._dest_fd, follow_symlinks=False)
                if (not stat.S_ISDIR(pst.st_mode) or pst.st_uid != os.geteuid()
                        or pst.st_dev != self._dest_key[0] or stat.S_IMODE(pst.st_mode) != 0o700
                        or pst.st_ino != journal["point_ino"]):
                    return False
            for rname, present in ((receipt_name, has_live_receipt), (ret_receipt, has_ret_receipt)):
                if not present:
                    continue
                rst = os.stat(rname, dir_fd=self._dest_fd, follow_symlinks=False)
                if (not stat.S_ISREG(rst.st_mode) or rst.st_uid != os.geteuid()
                        or rst.st_dev != self._dest_key[0] or stat.S_IMODE(rst.st_mode) != 0o600
                        or rst.st_nlink != 1 or rst.st_ino != journal["receipt_ino"]):
                    return False
                rec = _strict_json(self._read_private(self._dest_fd, rname, 65536))
                if (not isinstance(rec, dict) or rec.get("run_id") != run_id
                        or rec.get("manifest_sha256") != journal["manifest_sha256"]):
                    return False
            return True
        except (OSError, ValueError, TypeError, UnicodeError):
            return False

    def validate_live_point(self, run_id, *, pending=False):
        """Validate a live point directory, its receipt, manifest, and source-index."""
        name = f"point-{run_id}"
        receipt_name = f"receipt-{run_id}.json"
        pending_name = f"pending-receipt-{run_id}.json"
        actual_receipt = pending_name if pending else receipt_name
        fd = None
        try:
            fd = os.open(name, _DIR_FLAGS, dir_fd=self._dest_fd)
            st = os.fstat(fd)
            if (st.st_uid != os.geteuid() or st.st_dev != self._dest_key[0]
                    or stat.S_IMODE(st.st_mode) != 0o700):
                raise ValueError("unsafe point")
            receipt = _strict_json(self._read_private(self._dest_fd, actual_receipt, 65536))
            if not isinstance(receipt, dict):
                raise ValueError("invalid receipt")
            receipt_stat = os.stat(actual_receipt, dir_fd=self._dest_fd, follow_symlinks=False)
            digest = receipt.get("manifest_sha256")
            max_meta = 32 * 1024 * 1024
            expected = self._read_private(fd, "expected.json", max_meta)
            manifest = _strict_json(expected)
            if (receipt.get("run_id") != run_id
                    or receipt.get("status") not in VERIFIED_RECEIPT_STATUSES
                    or not isinstance(digest, str) or not SHA256_RE.fullmatch(digest)
                    or hashlib.sha256(expected).hexdigest() != digest
                    or not isinstance(manifest, dict) or manifest.get("run_id") != run_id):
                raise ValueError("invalid manifest")
            inventory_ns = receipt.get("inventory_ns")
            files_count = receipt.get("files")
            total_bytes = receipt.get("bytes")
            if any(not isinstance(v, int) or isinstance(v, bool) or v < 0
                   for v in (inventory_ns, files_count, total_bytes)):
                raise ValueError("invalid receipt fields")
            index_digest = receipt.get("source_index_sha256")
            has_index = not (receipt["status"] == "VERIFIED_AS_FOUND"
                             and "source_index_sha256" not in receipt)
            if has_index:
                if not isinstance(index_digest, str) or not SHA256_RE.fullmatch(index_digest):
                    raise ValueError("invalid index digest")
                index_raw = self._read_private(fd, "source-index.json", max_meta)
                index = _strict_json(index_raw)
                if (hashlib.sha256(index_raw).hexdigest() != index_digest
                        or not isinstance(index, dict) or index.get("run_id") != run_id
                        or type(index.get("version")) is not int or index["version"] != 1):
                    raise ValueError("invalid index")
            else:
                try:
                    os.stat("source-index.json", dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    raise ValueError("unexpected index")
            published_ns = receipt.get("published_ns")
            if type(published_ns) is not int or published_ns <= 0:
                published_ns = receipt_stat.st_mtime_ns
            published_seq = receipt.get("published_seq", 0)
            if type(published_seq) is not int or published_seq < 0:
                raise ValueError("invalid publication sequence")
            if pending:
                return {"run_id": run_id, "point_name": name,
                        "pending_receipt_name": pending_name,
                        "receipt_name": receipt_name, "manifest_sha256": digest,
                        "source_index_sha256": index_digest,
                        "has_source_index": has_index}
            return {"run_id": run_id, "point_name": name,
                    "receipt_name": receipt_name, "status": receipt["status"],
                    "inventory_ns": inventory_ns, "files": files_count,
                    "bytes": total_bytes, "manifest_sha256": digest,
                    "source_index_sha256": index_digest, "published_ns": published_ns,
                    "published_seq": published_seq,
                    "has_source_index": has_index, "mode": receipt.get("mode")}
        finally:
            if fd is not None:
                os.close(fd)

    def inspect_points(self):
        points, corrupt, incomplete = [], [], []
        ids, raw_retiring_ids, retiring_ids = set(), set(), set()
        names = set(os.listdir(self._dest_fd))
        journal = read_prune_journal(self._dest_fd)
        if journal == "INVALID":
            corrupt.append({"run_id": "__prune_journal__", "reason": "INTEGRITY"})
        q_dirs = {n for n in names if n.startswith(QUARANTINE_DIR_PREFIX)}
        if isinstance(journal, dict) and journal.get("phase") == "cleanup_tmp":
            if not self._validate_cleanup_tmp_quarantine(journal, q_dirs):
                corrupt.append({"run_id": "__prune_quarantine__", "reason": "INTEGRITY"})
        elif q_dirs:
            if isinstance(journal, dict) and q_dirs == {journal.get("quarantine_dir")}:
                raw_retiring_ids.add(journal["run_id"])
            elif (isinstance(journal, dict) and len(q_dirs) == 1
                  and (not journal.get("quarantine_dir") or journal.get("quarantine_dir") not in q_dirs)
                  and self._is_empty_prepared_quarantine_dir(next(iter(q_dirs)))):
                raw_retiring_ids.add(journal["run_id"])
            elif journal is None and len(q_dirs) == 1 and self._is_empty_prepared_quarantine_dir(next(iter(q_dirs))):
                pass
            else:
                corrupt.append({"run_id": "__prune_quarantine__", "reason": "INTEGRITY"})
        for name in names:
            match = re.fullmatch(r"(?:point-([0-9a-f]{32})|receipt-([0-9a-f]{32})\.json)", name)
            if match:
                ids.add(match.group(1) or match.group(2))
            else:
                rmatch = re.fullmatch(
                    r"(?:retiring-point-([0-9a-f]{32})|retiring-receipt-([0-9a-f]{32})\.json)",
                    name)
                if rmatch:
                    raw_retiring_ids.add(rmatch.group(1) or rmatch.group(2))
        for run_id in sorted(raw_retiring_ids):
            if self._validate_retiring_state(run_id, names, journal):
                retiring_ids.add(run_id)
                ids.discard(run_id)
            else:
                corrupt.append({"run_id": run_id, "reason": "INTEGRITY"})
                ids.discard(run_id)
        for run_id in sorted(ids):
            name = f"point-{run_id}"
            receipt_name = f"receipt-{run_id}.json"
            pending_name = f"pending-receipt-{run_id}.json"
            pending = receipt_name not in names and name in names and pending_name in names
            try:
                validated = self.validate_live_point(run_id, pending=pending)
                if pending:
                    incomplete.append(validated)
                else:
                    points.append(validated)
            except (OSError, ValueError, TypeError, AttributeError, RecursionError):
                corrupt.append({"run_id": run_id, "reason": "INTEGRITY"})
        points.sort(key=lambda item: (item["published_seq"], item["published_ns"],
                                      item["inventory_ns"], item["run_id"]))
        return {"verified": points, "corrupt": corrupt, "incomplete_publications": incomplete,
                "retiring": sorted(retiring_ids)}

    def discover_verified_points(self):
        return self.inspect_points()["verified"]

    def latest_verified_point(self):
        points = self.discover_verified_points()
        return points[-1] if points else None
