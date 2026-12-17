"""Coordinator audit run-lock, reservation, and schedule-fence binding for camera pruning."""

import fcntl
import os
import re
import stat

from . import framing

AUDIT_LEDGER_FILENAME = "retention-audit.json"
MAX_AUDIT_LEDGER_BYTES = 4 * 1024 * 1024
SCHEDULE_JOURNAL_FILENAME = ".backup-schedule-journal.json"
SCHEDULE_JOURNAL_TMP = ".backup-schedule-journal.json.tmp"
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK


def _check_flock_held(probe_fd, *, err_cls):
    try:
        fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    try:
        fcntl.flock(probe_fd, fcntl.LOCK_UN)
    except OSError:
        pass
    raise err_cls("ORCHESTRATOR_REQUIRED")


class AuditCoordinatorBinding:
    """Verifies inherited audit run-lock FD, reserve file, audit checkpoint, and optional schedule fence."""

    def __init__(self, audit_dir, apply_id, run_lock_fd, dest_dev_ino, *,
                 schedule_state_dir=None, schedule_fence_fd=None,
                 open_private_dir_fn=None, read_private_file_fn=None, error_cls=None):
        if open_private_dir_fn is None or read_private_file_fn is None or error_cls is None:
            from . import prune_scratch
            open_private_dir_fn = open_private_dir_fn or prune_scratch.open_private_dir_path
            read_private_file_fn = read_private_file_fn or prune_scratch.read_private_file
            error_cls = error_cls or prune_scratch.PruneError
        self._open_private_dir = open_private_dir_fn
        self._read_private_file = read_private_file_fn
        self._err = error_cls
        if (not isinstance(apply_id, str) or not _UUID_RE.fullmatch(apply_id)
                or not isinstance(audit_dir, str) or not audit_dir or "\x00" in audit_dir
                or not os.path.isabs(audit_dir) or os.path.normpath(audit_dir) != audit_dir
                or isinstance(run_lock_fd, bool) or not isinstance(run_lock_fd, int)
                or run_lock_fd < 3):
            raise self._err("ORCHESTRATOR_REQUIRED")
        if (schedule_state_dir is None) != (schedule_fence_fd is None):
            raise self._err("ORCHESTRATOR_REQUIRED")
        if schedule_state_dir is not None:
            if (not isinstance(schedule_state_dir, str) or not schedule_state_dir
                    or "\x00" in schedule_state_dir or not os.path.isabs(schedule_state_dir)
                    or os.path.normpath(schedule_state_dir) != schedule_state_dir
                    or isinstance(schedule_fence_fd, bool) or not isinstance(schedule_fence_fd, int)
                    or schedule_fence_fd < 3):
                raise self._err("ORCHESTRATOR_REQUIRED")
        self._audit_dir = audit_dir
        self._apply_id = apply_id
        self._run_lock_fd = run_lock_fd
        self._dest_dev_ino = dest_dev_ino
        self._lock_leaf = f".retention-apply-{apply_id}.lock"
        self._reserve_leaf = f".retention-audit-{apply_id}.reserve"
        self._audit_fd = None
        self._dev = None
        self._identity = None
        self._schedule_dir = schedule_state_dir
        self._schedule_fence_fd = schedule_fence_fd
        self._schedule_fd = None
        self._schedule_identity = None

    def __enter__(self):
        try:
            self._audit_fd = self._open_private_dir(self._audit_dir)
            st = os.fstat(self._audit_fd)
            if (stat.S_IMODE(st.st_mode) != 0o700 or st.st_uid != os.geteuid()
                    or (st.st_dev, st.st_ino) == self._dest_dev_ino):
                raise self._err("ORCHESTRATOR_REQUIRED")
            self._dev = st.st_dev
            self._identity = {
                "dev": str(st.st_dev), "ino": str(st.st_ino),
                "uid": int(st.st_uid), "mode": stat.S_IMODE(st.st_mode),
            }
            self.assert_run_lock_held()
            if self._schedule_dir is not None:
                self._schedule_fd = self._open_private_dir(self._schedule_dir)
                sst = os.fstat(self._schedule_fd)
                if (stat.S_IMODE(sst.st_mode) != 0o700 or sst.st_uid != os.geteuid()
                        or (sst.st_dev, sst.st_ino) == self._dest_dev_ino):
                    raise self._err("ACTIVE_RESTORE_LOCK")
                self._schedule_identity = (sst.st_dev, sst.st_ino, sst.st_uid, stat.S_IMODE(sst.st_mode))
                self.assert_schedule_fence_safe(None)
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
                raise self._err("ORCHESTRATOR_REQUIRED")
            lst = os.stat(self._lock_leaf, dir_fd=self._audit_fd, follow_symlinks=False)
            fst = os.fstat(self._run_lock_fd)
            if (not stat.S_ISREG(fst.st_mode) or fst.st_uid != os.geteuid()
                    or stat.S_IMODE(fst.st_mode) != 0o600 or fst.st_nlink != 1
                    or fst.st_dev != self._dev or lst.st_dev != self._dev
                    or fst.st_ino != lst.st_ino):
                raise self._err("ORCHESTRATOR_REQUIRED")
            probe_fd = os.open(self._lock_leaf, _FILE_FLAGS, dir_fd=self._audit_fd)
            try:
                _check_flock_held(probe_fd, err_cls=self._err)
            finally:
                os.close(probe_fd)
        except self._err:
            raise
        except OSError as exc:
            raise self._err("ORCHESTRATOR_REQUIRED") from exc

    def assert_reservation_valid(self):
        try:
            fd = os.open(self._reserve_leaf, _FILE_FLAGS, dir_fd=self._audit_fd)
            try:
                st = os.fstat(fd)
                lst = os.stat(self._reserve_leaf, dir_fd=self._audit_fd, follow_symlinks=False)
                alloc_bytes = getattr(st, "st_blocks", 0) * 512
                if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                        or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                        or st.st_dev != self._dev or lst.st_dev != self._dev
                        or st.st_ino != lst.st_ino
                        or st.st_size < MAX_AUDIT_LEDGER_BYTES
                        or alloc_bytes < MAX_AUDIT_LEDGER_BYTES):
                    raise self._err("ORCHESTRATOR_REQUIRED")
            finally:
                os.close(fd)
        except self._err:
            raise
        except OSError as exc:
            raise self._err("ORCHESTRATOR_REQUIRED") from exc

    def assert_schedule_fence_safe(self, run_id):
        if self._schedule_dir is None:
            return
        try:
            fst = os.fstat(self._schedule_fence_fd)
            dst = os.fstat(self._schedule_fd)
            pst = os.stat(self._schedule_dir, follow_symlinks=False)
            cur = (dst.st_dev, dst.st_ino, dst.st_uid, stat.S_IMODE(dst.st_mode))
            if (cur != self._schedule_identity
                    or (fst.st_dev, fst.st_ino) != (dst.st_dev, dst.st_ino)
                    or (pst.st_dev, pst.st_ino, pst.st_uid, stat.S_IMODE(pst.st_mode)) != self._schedule_identity
                    or os.path.realpath(f"/proc/self/fd/{self._schedule_fence_fd}") != self._schedule_dir
                    or os.path.realpath(f"/proc/self/fd/{self._schedule_fd}") != self._schedule_dir):
                raise self._err("ACTIVE_RESTORE_LOCK")
            probe_fd = self._open_private_dir(self._schedule_dir)
            try:
                try:
                    fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    try:
                        fcntl.flock(probe_fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                    raise self._err("ACTIVE_RESTORE_LOCK")
            finally:
                os.close(probe_fd)
            try:
                os.stat(SCHEDULE_JOURNAL_TMP, dir_fd=self._schedule_fd, follow_symlinks=False)
                raise self._err("ACTIVE_RESTORE_LOCK")
            except FileNotFoundError:
                pass
            try:
                raw, _ = self._read_private_file(self._schedule_fd, SCHEDULE_JOURNAL_FILENAME, MAX_AUDIT_LEDGER_BYTES)
            except FileNotFoundError:
                return
            except (OSError, ValueError) as exc:
                raise self._err("ACTIVE_RESTORE_LOCK") from exc
            try:
                doc = framing.parse_strict_json(raw)
            except (ValueError, framing.FramingError) as exc:
                raise self._err("ACTIVE_RESTORE_LOCK") from exc
            if (not isinstance(doc, dict) or doc.get("version") != 1
                    or doc.get("activeCycle") is not None
                    or doc.get("reconciliationLatched") is not None):
                raise self._err("ACTIVE_RESTORE_LOCK")
            rid_obj = doc.get("rootIdentity")
            if (not isinstance(rid_obj, dict)
                    or rid_obj.get("dev") != dst.st_dev
                    or rid_obj.get("ino") != dst.st_ino
                    or rid_obj.get("uid") != dst.st_uid
                    or rid_obj.get("mode") != stat.S_IMODE(dst.st_mode)):
                raise self._err("ACTIVE_RESTORE_LOCK")
            if run_id is not None:
                latest = doc.get("latestVerifiedCycle")
                if isinstance(latest, dict):
                    t2 = latest.get("track2")
                    if isinstance(t2, dict) and t2.get("runId") == run_id:
                        raise self._err("PROTECTED_POINT_REFUSED")
        except self._err:
            raise
        except OSError as exc:
            raise self._err("ACTIVE_RESTORE_LOCK") from exc

    def _load_active_scopes(self):
        self.assert_run_lock_held()
        self.assert_reservation_valid()
        try:
            raw, _ = self._read_private_file(self._audit_fd, AUDIT_LEDGER_FILENAME, MAX_AUDIT_LEDGER_BYTES)
            ledger = framing.parse_strict_json(raw)
        except (OSError, ValueError, framing.FramingError) as exc:
            raise self._err("ORCHESTRATOR_REQUIRED") from exc
        if (not isinstance(ledger, dict) or ledger.get("version") != 1
                or ledger.get("root_identity") != self._identity
                or not isinstance(ledger.get("records"), list)):
            raise self._err("ORCHESTRATOR_REQUIRED")
        record = next((r for r in ledger["records"]
                       if isinstance(r, dict) and r.get("apply_id") == self._apply_id), None)
        if not record or record.get("status") != "in_progress":
            raise self._err("ORCHESTRATOR_REQUIRED")
        scopes = record.get("scopes")
        if not isinstance(scopes, list):
            raise self._err("ORCHESTRATOR_REQUIRED")
        return scopes

    def verify_point_authorized(self, run_id, manifest_sha256):
        self.assert_schedule_fence_safe(run_id)
        for scope in self._load_active_scopes():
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
        raise self._err("ORCHESTRATOR_REQUIRED")

    def verify_recovery_authorized(self, run_id, manifest_sha256):
        self.assert_schedule_fence_safe(run_id)
        for scope in self._load_active_scopes():
            if not isinstance(scope, dict) or scope.get("category") != "raw_camera_media":
                continue
            if run_id is None:
                return
            pending = scope.get("pending_point")
            if (isinstance(pending, dict)
                    and pending.get("point_id") == run_id
                    and pending.get("manifest_sha256") == manifest_sha256):
                return
        raise self._err("ORCHESTRATOR_REQUIRED")

    def close(self):
        if self._schedule_fd is not None:
            try:
                os.close(self._schedule_fd)
            finally:
                self._schedule_fd = None
        if self._audit_fd is not None:
            try:
                os.close(self._audit_fd)
            finally:
                self._audit_fd = None

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False
