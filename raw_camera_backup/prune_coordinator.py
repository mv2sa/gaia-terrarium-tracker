"""Coordinator audit run-lock, reservation, and schedule-fence binding for camera pruning."""

from datetime import datetime, timezone
import os
import re
import stat

from . import framing

AUDIT_LEDGER_FILENAME = "retention-audit.json"
MAX_AUDIT_LEDGER_BYTES = 4 * 1024 * 1024
SCHEDULE_JOURNAL_FILENAME = ".backup-schedule-journal.json"
SCHEDULE_JOURNAL_TMP = ".backup-schedule-journal.json.tmp"
SCHEDULE_RESTORE_FENCE_FILENAME = ".backup-schedule.restore-fenced"
MAX_SCHEDULE_HISTORY_RUNS = 90
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_RUN_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
_CODE_RE = re.compile(r"^[A-Z0-9_]{1,80}$")
_DEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_LEAF_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_FDINFO_FLOCK_RE = re.compile(
    r"^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+(WRITE|READ)\s+\d+\s+[0-9a-fA-F]+:[0-9a-fA-F]+:(\d+)\s+0\s+EOF\n?$"
)
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK

_TRIGGERS = frozenset({"scheduled", "startup_catchup", "retry", "manual_test"})
_TERMINAL_STATUSES = frozenset({"verified", "failed", "interrupted", "cancelled"})
_TRACK1_STATUSES = frozenset({"pending", "running", "verified", "failed", "cancelled", "interrupted"})
_TRACK1_PHASES = frozenset({
    "pending", "exporting", "temp-create-intent", "temp-owned",
    "publication-intent", "verified", "failed", "cancelled", "interrupted",
})
_TRACK2_STATUSES = frozenset({"pending", "running", "verified", "failed", "cancelled", "interrupted"})
_RISK_CONDITIONS = frozenset({"same-filesystem", "different-filesystem-unverified", "unknown"})
_CAMERA_MODES = frozenset({"full", "bind", "incremental"})

_STATE_KEYS = frozenset({
    "version", "rootIdentity", "latestVerifiedCycle", "activeCycle",
    "retryState", "reconciliationLatched", "restoreFenced", "runs",
})
_ROOT_ID_KEYS = frozenset({"dev", "ino", "uid", "mode"})
_TRACK1_KEYS = frozenset({
    "status", "phase", "attemptId", "destinationId", "archiveLeaf", "archiveTempLeaf", "receiptLeaf",
    "sha256", "bytes", "generatedAt", "sensorSnapshotTime", "verifiedAt", "riskCondition",
    "independence", "errorCode",
})
_TRACK2_KEYS = frozenset({
    "status", "runId", "mode", "files", "bytes", "transferredFiles", "transferredBytes",
    "reusedFiles", "manifestSha256", "inventoryIso", "publishedSeq", "errorCode",
})
_VERIFIED_KEYS = frozenset({
    "cycleId", "attemptId", "scheduleDay", "startedAt", "completedAt",
    "cutoff", "track1Cutoff", "track2Cutoff", "trackSkewSeconds",
    "encryption", "appCaptureMode", "mediaCaptureMode", "track1", "track2",
})
_RUN_KEYS = frozenset({
    "cycleId", "attemptId", "scheduleDay", "trigger", "status", "startedAt", "endedAt",
    "cutoff", "track1Cutoff", "track2Cutoff", "trackSkewSeconds", "errorCode", "track1", "track2",
})
_RETRY_KEYS = frozenset({
    "scheduleDay", "attemptsForDay", "nextRetryAt", "terminalForDay", "lastErrorCode", "updatedAt",
})


def _is_nonneg_int(val):
    return type(val) is int and val >= 0


def _is_pos_int(val):
    return type(val) is int and val > 0


def _is_iso(val):
    if not isinstance(val, str) or not _ISO_RE.fullmatch(val):
        return False
    try:
        dt = datetime.fromisoformat(val[:-1] + "+00:00").astimezone(timezone.utc)
        return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z" == val
    except ValueError:
        return False


def _is_nullable(val, pred):
    return val is None or pred(val)


def _match_re(regex):
    return lambda val: isinstance(val, str) and bool(regex.fullmatch(val))


_is_uuid = _match_re(_UUID_RE)
_is_sha256 = _match_re(_SHA256_RE)
_is_run_id = _match_re(_RUN_ID_RE)
_is_day = _match_re(_DAY_RE)
_is_code = _match_re(_CODE_RE)
_is_dest_id = _match_re(_DEST_ID_RE)
_is_leaf = _match_re(_LEAF_RE)


def _valid_track1(val, *, require_verified=False):
    if (not isinstance(val, dict) or set(val) != _TRACK1_KEYS
            or val["status"] not in _TRACK1_STATUSES or val["phase"] not in _TRACK1_PHASES
            or not _is_uuid(val["attemptId"])
            or not _is_nullable(val["destinationId"], _is_dest_id)
            or not _is_nullable(val["archiveLeaf"], _is_leaf)
            or not _is_nullable(val["archiveTempLeaf"], _is_leaf)
            or not _is_nullable(val["receiptLeaf"], _is_leaf)
            or not _is_nullable(val["sha256"], _is_sha256)
            or not _is_nullable(val["bytes"], _is_pos_int)
            or not _is_nullable(val["generatedAt"], _is_iso)
            or not _is_nullable(val["sensorSnapshotTime"], _is_iso)
            or not _is_nullable(val["verifiedAt"], _is_iso)
            or not _is_nullable(val["riskCondition"], lambda v: isinstance(v, str) and v in _RISK_CONDITIONS)
            or val["independence"] != "unverified"
            or not _is_nullable(val["errorCode"], _is_code)):
        return False
    if require_verified and (
            val["status"] != "verified" or val["phase"] != "verified" or val["errorCode"] is not None
            or not val["destinationId"] or not val["archiveLeaf"] or not val["receiptLeaf"]
            or not val["sha256"] or not val["bytes"] or not val["generatedAt"]
            or not val["verifiedAt"] or not val["riskCondition"]):
        return False
    return True


def _valid_track2(val, *, require_verified=False):
    if (not isinstance(val, dict) or set(val) != _TRACK2_KEYS
            or val["status"] not in _TRACK2_STATUSES
            or not _is_nullable(val["runId"], _is_run_id)
            or not _is_nullable(val["mode"], lambda v: isinstance(v, str) and v in _CAMERA_MODES)
            or not _is_nullable(val["files"], _is_nonneg_int)
            or not _is_nullable(val["bytes"], _is_nonneg_int)
            or not _is_nullable(val["transferredFiles"], _is_nonneg_int)
            or not _is_nullable(val["transferredBytes"], _is_nonneg_int)
            or not _is_nullable(val["reusedFiles"], _is_nonneg_int)
            or not _is_nullable(val["manifestSha256"], _is_sha256)
            or not _is_nullable(val["inventoryIso"], _is_iso)
            or not _is_nullable(val["publishedSeq"], _is_pos_int)
            or not _is_nullable(val["errorCode"], _is_code)):
        return False
    if require_verified and (
            val["status"] != "verified" or val["errorCode"] is not None
            or not val["runId"] or not val["mode"]
            or val["files"] is None or val["bytes"] is None
            or val["transferredFiles"] is None or val["transferredBytes"] is None
            or val["reusedFiles"] is None or not val["manifestSha256"]
            or not val["inventoryIso"] or val["publishedSeq"] is None):
        return False
    return True


def _valid_verified_cycle(val):
    if val is None:
        return True
    if (not isinstance(val, dict) or set(val) != _VERIFIED_KEYS
            or not _is_uuid(val["cycleId"]) or not _is_uuid(val["attemptId"])
            or not _is_day(val["scheduleDay"])
            or not _is_nonneg_int(val["startedAt"]) or not _is_nonneg_int(val["completedAt"])
            or val["completedAt"] < val["startedAt"]
            or not _is_iso(val["cutoff"]) or not _is_iso(val["track1Cutoff"])
            or not _is_iso(val["track2Cutoff"]) or not _is_nonneg_int(val["trackSkewSeconds"])
            or val["encryption"] != "plain"
            or val["appCaptureMode"] != "full-selective-v2-dla"
            or val["mediaCaptureMode"] != "incremental-c13"):
        return False
    return (_valid_track1(val["track1"], require_verified=True)
            and _valid_track2(val["track2"], require_verified=True)
            and val["track1"]["attemptId"] == val["attemptId"])


def _valid_run_entry(val):
    if (not isinstance(val, dict) or set(val) != _RUN_KEYS
            or not _is_uuid(val["cycleId"]) or not _is_uuid(val["attemptId"])
            or not _is_day(val["scheduleDay"]) or val["trigger"] not in _TRIGGERS
            or val["status"] not in _TERMINAL_STATUSES
            or not _is_nonneg_int(val["startedAt"]) or not _is_nonneg_int(val["endedAt"])
            or val["endedAt"] < val["startedAt"]
            or not _is_nullable(val["cutoff"], _is_iso)
            or not _is_nullable(val["track1Cutoff"], _is_iso)
            or not _is_nullable(val["track2Cutoff"], _is_iso)
            or not _is_nullable(val["trackSkewSeconds"], _is_nonneg_int)
            or not _is_nullable(val["errorCode"], _is_code)):
        return False
    verified = val["status"] == "verified"
    return (_valid_track1(val["track1"], require_verified=verified)
            and _valid_track2(val["track2"], require_verified=verified))


def _valid_retry_state(val):
    if val is None:
        return True
    return (isinstance(val, dict) and set(val) == _RETRY_KEYS
            and _is_day(val["scheduleDay"]) and _is_pos_int(val["attemptsForDay"])
            and _is_nullable(val["nextRetryAt"], _is_nonneg_int)
            and type(val["terminalForDay"]) is bool
            and _is_code(val["lastErrorCode"]) and _is_nonneg_int(val["updatedAt"]))


def _validate_schedule_journal_doc(doc, expected_root):
    if (not isinstance(doc, dict) or set(doc) != _STATE_KEYS
            or type(doc["version"]) is not int or doc["version"] != 1
            or doc["activeCycle"] is not None
            or doc["reconciliationLatched"] is not None
            or doc["restoreFenced"] is not False
            or not isinstance(doc["runs"], list)
            or len(doc["runs"]) > MAX_SCHEDULE_HISTORY_RUNS):
        return False
    rid = doc["rootIdentity"]
    if (not isinstance(rid, dict) or set(rid) != _ROOT_ID_KEYS
            or rid["dev"] != expected_root[0] or rid["ino"] != expected_root[1]
            or rid["uid"] != expected_root[2] or rid["mode"] != expected_root[3]):
        return False
    if not _valid_verified_cycle(doc["latestVerifiedCycle"]) or not _valid_retry_state(doc["retryState"]):
        return False
    return all(_valid_run_entry(entry) for entry in doc["runs"])


def _assert_fd_holds_flock(fd, allowed_modes, expected_ino, *, err_cls, err_code):
    """Verify directly via Linux /proc/self/fdinfo/<fd> that THIS open file description holds flock."""
    try:
        with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as stream:
            for line in stream:
                match = _FDINFO_FLOCK_RE.fullmatch(line)
                if match and match.group(1) in allowed_modes and int(match.group(2)) == expected_ino:
                    return
    except (OSError, UnicodeError, ValueError) as exc:
        raise err_cls(err_code) from exc
    raise err_cls(err_code)


class AuditCoordinatorBinding:
    """Verifies inherited audit run-lock FD, reserve file, audit checkpoint, and mandatory schedule fence."""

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
        self._schedule_journal_seen = False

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
            _assert_fd_holds_flock(
                self._run_lock_fd, {"WRITE"}, fst.st_ino,
                err_cls=self._err, err_code="ORCHESTRATOR_REQUIRED",
            )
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
            _assert_fd_holds_flock(
                self._schedule_fence_fd, {"READ", "WRITE"}, fst.st_ino,
                err_cls=self._err, err_code="ACTIVE_RESTORE_LOCK",
            )
            for marker_leaf in (SCHEDULE_JOURNAL_TMP, SCHEDULE_RESTORE_FENCE_FILENAME):
                try:
                    os.stat(marker_leaf, dir_fd=self._schedule_fd, follow_symlinks=False)
                    raise self._err("ACTIVE_RESTORE_LOCK")
                except FileNotFoundError:
                    pass
            try:
                raw, _ = self._read_private_file(self._schedule_fd, SCHEDULE_JOURNAL_FILENAME, MAX_AUDIT_LEDGER_BYTES)
            except FileNotFoundError:
                if self._schedule_journal_seen:
                    raise self._err("ACTIVE_RESTORE_LOCK")
                return
            except (OSError, ValueError) as exc:
                raise self._err("ACTIVE_RESTORE_LOCK") from exc
            self._schedule_journal_seen = True
            try:
                doc = framing.parse_strict_json(raw)
            except (ValueError, framing.FramingError) as exc:
                raise self._err("ACTIVE_RESTORE_LOCK") from exc
            if not _validate_schedule_journal_doc(doc, self._schedule_identity):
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

    def _scope_authorizes_point(self, scope, run_id, manifest_sha256):
        pending = scope.get("pending_point")
        planned = scope.get("planned_candidates")
        return bool(
            isinstance(pending, dict)
            and pending.get("point_id") == run_id
            and pending.get("manifest_sha256") == manifest_sha256
            and isinstance(planned, list)
            and any(isinstance(c, dict)
                    and c.get("point_id") == run_id
                    and c.get("manifest_sha256") == manifest_sha256
                    for c in planned)
        )

    def verify_point_authorized(self, run_id, manifest_sha256):
        self.assert_schedule_fence_safe(run_id)
        for scope in self._load_active_scopes():
            if isinstance(scope, dict) and scope.get("category") == "raw_camera_media":
                if self._scope_authorizes_point(scope, run_id, manifest_sha256):
                    return
        raise self._err("ORCHESTRATOR_REQUIRED")

    def verify_recovery_authorized(self, run_id, manifest_sha256):
        self.assert_schedule_fence_safe(run_id)
        for scope in self._load_active_scopes():
            if not isinstance(scope, dict) or scope.get("category") != "raw_camera_media":
                continue
            if run_id is None:
                return
            if self._scope_authorizes_point(scope, run_id, manifest_sha256):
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
