"""Explicit, dry-run-default, crash-safe pruning for verified raw camera backup points."""

import contextlib
import datetime
import errno
import hashlib
import os
import re
import secrets
import stat
import sys
import time

from . import admission, framing, receiver
from .prune_scratch import (
    MAX_DEPTH,
    MAX_ENTRIES,
    PRUNE_JOURNAL_FILENAME,
    PRUNE_JOURNAL_STAGE,
    PRUNE_JOURNAL_TMP,
    QUARANTINE_DIR_PREFIX,
    RETIRING_POINT_PREFIX,
    RETIRING_RECEIPT_PREFIX,
    AuditCoordinatorBinding,
    HoldCameraScratchLocks,
    PruneError,
    map_os_error,
    open_quarantine_dir,
    read_private_file,
    recover_retiring as recover_retiring_points,
    renameat2_noreplace,
    revalidate_camera_survivors,
    unlink_journal_if_present as _unlink_journal_if_present,
    verify_quarantine_dir_state,
    write_prune_journal as _write_prune_journal,
)

PINS_FILENAME = ".retention-pins.json"
_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_ISO_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
MAX_PINS = 512
MAX_POINTS = 500
MAX_KEEP_LAST = 10000
MAX_KEEP_DAYS = 36500
MAX_AUTH_LINE_BYTES = 4096

_cancel_state = {"requested": False, "defer_depth": 0}


def reset_cancel_state():
    _cancel_state["requested"] = False
    _cancel_state["defer_depth"] = 0


def request_cancel():
    _cancel_state["requested"] = True
    if _cancel_state["defer_depth"] == 0:
        raise PruneError("CANCELLED")


def _check_cancelled():
    if _cancel_state["requested"]:
        raise PruneError("CANCELLED")


@contextlib.contextmanager
def _defer_cancel():
    _cancel_state["defer_depth"] += 1
    try:
        yield
    finally:
        _cancel_state["defer_depth"] -= 1
        if _cancel_state["defer_depth"] == 0 and _cancel_state["requested"]:
            raise PruneError("CANCELLED")


_EPOCH_UTC = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)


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
    delta = dt - _EPOCH_UTC
    ms = ((delta.days * 86400 + delta.seconds) * 1000) + milli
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


def _read_pins(dest_fd):
    try:
        raw, _ = read_private_file(dest_fd, PINS_FILENAME, 65536, allow_readonly_mode=True)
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
            continue
        if policy["keep_last"] is not None and idx < policy["keep_last"]:
            reasons.append("within_keep_last")
        point_ms = point["inventory_ns"] // 1_000_000
        if policy["resolved_cutoff_ms"] is not None and point_ms >= policy["resolved_cutoff_ms"]:
            reasons.append("within_age_window")
        if reasons:
            protected.append(dict(point, protection_reasons=reasons))
        else:
            reason = ("outside_keep_last_and_age_window"
                      if policy["keep_last"] is not None and policy["resolved_cutoff_ms"] is not None
                      else ("exceeds_keep_last" if policy["keep_last"] is not None else "older_than_cutoff"))
            candidates.append(dict(point, reason=reason))
    return protected, candidates


def _validate_point_tree_and_collect_inodes(dest_fd, point, dest_dev, mount_id, inode_sizes, inode_nlinks=None):
    """Verify exact manifest tree membership (zero unmanifested entries) and return pinned identities."""
    keys = {}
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
        raw_expected, est = read_private_file(pfd, "expected.json", framing.DEFAULT_MAX_METADATA_JSON)
        if hashlib.sha256(raw_expected).hexdigest() != point["manifest_sha256"]:
            raise PruneError("INTEGRITY")
        manifest = framing.parse_strict_json(raw_expected)
        expected_map = receiver._manifest(manifest, point["run_id"])
        ekey = (est.st_dev, est.st_ino)
        keys[ekey] = keys.get(ekey, 0) + 1
        inode_sizes[ekey] = est.st_size
        if inode_nlinks is not None:
            inode_nlinks[ekey] = est.st_nlink
        entry_identities = {"expected.json": {"ino": est.st_ino, "is_dir": False}}
        if point["has_source_index"]:
            raw_idx, ist = read_private_file(pfd, "source-index.json", framing.DEFAULT_MAX_METADATA_JSON)
            if hashlib.sha256(raw_idx).hexdigest() != point["source_index_sha256"]:
                raise PruneError("INTEGRITY")
            receiver._index(framing.parse_strict_json(raw_idx), manifest)
            ikey = (ist.st_dev, ist.st_ino)
            keys[ikey] = keys.get(ikey, 0) + 1
            inode_sizes[ikey] = ist.st_size
            if inode_nlinks is not None:
                inode_nlinks[ikey] = ist.st_nlink
            entry_identities["source-index.json"] = {"ino": ist.st_ino, "is_dir": False}
        expected_dirs = {"/".join(rel.split("/")[:d]) for rel in expected_map for d in (1, 2, 3)}
        frames_fd = os.open("frames", _DIR_FLAGS, dir_fd=pfd)
        fst = os.fstat(frames_fd)
        if (fst.st_uid != os.geteuid() or fst.st_dev != dest_dev
                or stat.S_IMODE(fst.st_mode) != 0o700 or admission.fd_mount_id(frames_fd) != mount_id):
            raise PruneError("INTEGRITY")
        entry_identities["frames"] = {"ino": fst.st_ino, "is_dir": True}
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
                        cst = os.fstat(child)
                        if (cst.st_dev, cst.st_ino) != (st.st_dev, st.st_ino) or admission.fd_mount_id(child) != mount_id:
                            raise PruneError("UNSAFE_ENTRY")
                        entry_identities[f"frames/{rel}"] = {"ino": cst.st_ino, "is_dir": True}
                        walk(child, rel, depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(st.st_mode):
                    if (rel not in expected_map or stat.S_IMODE(st.st_mode) != 0o600
                            or st.st_size != expected_map[rel]["size"]):
                        raise PruneError("INTEGRITY")
                    found.add(rel)
                    key = (st.st_dev, st.st_ino)
                    keys[key] = keys.get(key, 0) + 1
                    inode_sizes[key] = st.st_size
                    if inode_nlinks is not None:
                        inode_nlinks[key] = st.st_nlink
                    entry_identities[f"frames/{rel}"] = {"ino": st.st_ino, "is_dir": False}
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
    keys[rkey] = keys.get(rkey, 0) + 1
    inode_sizes[rkey] = rst.st_size
    if inode_nlinks is not None:
        inode_nlinks[rkey] = rst.st_nlink
    allowed_paths = set(expected_top) | {f"frames/{d}" for d in expected_dirs} | {f"frames/{f}" for f in expected_map}
    if set(entry_identities) != allowed_paths:
        raise PruneError("INTEGRITY")
    return keys, {
        "point_obj_key": point_obj_key, "receipt_obj_key": receiver.object_key(rst),
        "allowed_paths": allowed_paths, "entry_identities": entry_identities,
    }


def _estimate_reclaimable_bytes(dest_fd, protected, candidates, dest_dev, mount_id):
    if not candidates:
        return 0, {}, {}
    inode_sizes, inode_nlinks, protected_inodes, candidate_identities = {}, {}, set(), {}
    for point in protected:
        key_links, _ = _validate_point_tree_and_collect_inodes(
            dest_fd, point, dest_dev, mount_id, inode_sizes, inode_nlinks)
        protected_inodes.update(key_links)
    candidate_maps, candidate_link_counts = {}, {}
    for point in candidates:
        key_links, identity = _validate_point_tree_and_collect_inodes(
            dest_fd, point, dest_dev, mount_id, inode_sizes, inode_nlinks)
        candidate_maps[point["run_id"]] = key_links
        candidate_identities[point["run_id"]] = identity
        for key, count in key_links.items():
            candidate_link_counts[key] = candidate_link_counts.get(key, 0) + count
    exclusive_by_id = {
        point["run_id"]: sum(
            inode_sizes[key] for key, pt_links in candidate_maps[point["run_id"]].items()
            if key not in protected_inodes and pt_links >= inode_nlinks.get(key, 1)
        )
        for point in candidates
    }
    total = sum(
        inode_sizes[key] for key, cand_links in candidate_link_counts.items()
        if key not in protected_inodes and cand_links >= inode_nlinks.get(key, 1)
    )
    return total, exclusive_by_id, candidate_identities


def _scrub_surviving_points(guard, protected_points):
    verified_inodes = {}
    survivor_records = []
    mount_id = guard._mount_id
    for point in protected_points:
        guard.revalidate()
        try:
            raw_receipt, rst = read_private_file(guard._dest_fd, point["receipt_name"], 65536)
            rlst = os.stat(point["receipt_name"], dir_fd=guard._dest_fd, follow_symlinks=False)
            if (rst.st_dev != guard.dest_key[0]
                    or receiver.object_key(rst) != receiver.object_key(rlst)):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            rec_obj = framing.parse_strict_json(raw_receipt)
            if (not isinstance(rec_obj, dict)
                    or rec_obj.get("status") not in admission.VERIFIED_RECEIPT_STATUSES
                    or rec_obj.get("run_id") != point["run_id"]
                    or rec_obj.get("manifest_sha256") != point["manifest_sha256"]
                    or rec_obj.get("inventory_ns") != point["inventory_ns"]
                    or rec_obj.get("files") != point["files"]
                    or rec_obj.get("bytes") != point["bytes"]):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            rec_has_index = not (rec_obj.get("status") == "VERIFIED_AS_FOUND"
                                 and "source_index_sha256" not in rec_obj)
            if rec_has_index != point["has_source_index"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            if point["has_source_index"] and rec_obj.get("source_index_sha256") != point["source_index_sha256"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            rec_pub_ns = rec_obj.get("published_ns")
            resolved_pub_ns = rec_pub_ns if (type(rec_pub_ns) is int and rec_pub_ns > 0) else rst.st_mtime_ns
            if (resolved_pub_ns != point["published_ns"]
                    or rec_obj.get("published_seq", 0) != point["published_seq"]):
                raise PruneError("SURVIVING_POINT_CORRUPT")
        except PruneError:
            raise
        except (OSError, ValueError, framing.FramingError) as exc:
            raise PruneError("SURVIVING_POINT_CORRUPT") from exc
        pfd = os.open(point["point_name"], _DIR_FLAGS, dir_fd=guard._dest_fd)
        frames_fd = None
        try:
            pst = os.fstat(pfd)
            if (pst.st_uid != os.geteuid() or pst.st_dev != guard.dest_key[0]
                    or stat.S_IMODE(pst.st_mode) != 0o700 or admission.fd_mount_id(pfd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            raw_expected, est = read_private_file(pfd, "expected.json", framing.DEFAULT_MAX_METADATA_JSON)
            if hashlib.sha256(raw_expected).hexdigest() != point["manifest_sha256"]:
                raise PruneError("SURVIVING_POINT_CORRUPT")
            manifest = framing.parse_strict_json(raw_expected)
            expected_map = receiver._manifest(manifest, point["run_id"])
            if (manifest.get("inventory_ns") != point["inventory_ns"]
                    or len(expected_map) != point["files"]
                    or sum(item["size"] for item in expected_map.values()) != point["bytes"]):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            source_index_key = None
            if point["has_source_index"]:
                raw_index, ist = read_private_file(pfd, "source-index.json", framing.DEFAULT_MAX_METADATA_JSON)
                if hashlib.sha256(raw_index).hexdigest() != point["source_index_sha256"]:
                    raise PruneError("SURVIVING_POINT_CORRUPT")
                receiver._index(framing.parse_strict_json(raw_index), manifest)
                source_index_key = receiver.object_key(ist)
            frames_fd = os.open("frames", _DIR_FLAGS, dir_fd=pfd)
            fst = os.fstat(frames_fd)
            if (fst.st_uid != os.geteuid() or fst.st_dev != guard.dest_key[0]
                    or stat.S_IMODE(fst.st_mode) != 0o700 or admission.fd_mount_id(frames_fd) != mount_id):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            point_entries = tuple(sorted(os.listdir(pfd)))
            expected_dirs = {"/".join(rel.split("/")[:d]) for rel in expected_map for d in (1, 2, 3)}
            found = set()
            frame_meta = {}
            dir_meta = {}

            def walk(cur_fd, prefix="", depth=1):
                if depth > MAX_DEPTH:
                    raise PruneError("SURVIVING_POINT_CORRUPT")
                entries = sorted(os.listdir(cur_fd))
                dir_meta[prefix] = (receiver.object_key(os.fstat(cur_fd)), tuple(entries))
                for leaf in entries:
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
                            frame_meta[rel] = (
                                before.st_dev, before.st_ino, before.st_uid,
                                stat.S_IMODE(before.st_mode), before.st_size, before.st_mtime_ns,
                                before.st_ctime_ns, before.st_nlink, item["sha256"],
                            )
                            found.add(rel)
                        finally:
                            os.close(child)
                    else:
                        raise PruneError("SURVIVING_POINT_CORRUPT")

            walk(frames_fd)
            if found != set(expected_map):
                raise PruneError("SURVIVING_POINT_CORRUPT")
            survivor_records.append({
                "point_name": point["point_name"],
                "receipt_name": point["receipt_name"],
                "point_obj_key": receiver.object_key(pst),
                "point_entries": point_entries,
                "receipt_obj_key": receiver.object_key(rst),
                "expected_json_key": receiver.object_key(est),
                "source_index_key": source_index_key,
                "frames_dir_key": receiver.object_key(fst),
                "dirs": dir_meta,
                "frames": frame_meta,
            })
        except PruneError:
            raise
        except (OSError, ValueError, framing.FramingError, receiver.ReceiverError,
                admission.AdmissionError) as exc:
            raise PruneError("SURVIVING_POINT_CORRUPT") from exc
        finally:
            if frames_fd is not None:
                os.close(frames_fd)
            os.close(pfd)
    return len(protected_points), survivor_records


def _unlink_file_pinned(dir_fd, leaf, dest_dev, mount_id, *, expected_ino=None,
                        require_nlink_one=True, progress=None, unlinked_inodes=None,
                        quarantine_dir_fd=None, quarantine_dir_ino=None, already_quarantined=False):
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
        ikey = (st.st_dev, st.st_ino)
        q_parent = dir_fd if already_quarantined else (
            quarantine_dir_fd if quarantine_dir_fd is not None else dir_fd
        )
        q_leaf = leaf if already_quarantined else secrets.token_hex(16)
        if not already_quarantined:
            try:
                renameat2_noreplace(dir_fd, leaf, q_parent, q_leaf)
            except OSError as exc:
                if exc.errno == errno.EEXIST:
                    raise PruneError("RETIRING_CLEANUP_REQUIRED") from exc
                raise
            fd_after = os.fstat(fd)
            qst = os.stat(q_leaf, dir_fd=q_parent, follow_symlinks=False)
            same_identity = (
                qst.st_dev == st.st_dev and qst.st_ino == st.st_ino
                and qst.st_uid == st.st_uid and qst.st_mode == st.st_mode
                and qst.st_size == st.st_size and qst.st_mtime_ns == st.st_mtime_ns
            )
            if not same_identity or receiver.object_key(qst) != receiver.object_key(fd_after):
                # Racing writer replaced leaf before quarantine rename: preserve inside quarantine dir!
                raise PruneError("UNSAFE_ENTRY")
        if quarantine_dir_ino is not None:
            verify_quarantine_dir_state(q_parent, quarantine_dir_ino, dest_dev, mount_id, q_leaf)
        accounted = False
        try:
            with _defer_cancel():
                fd_pre = os.fstat(fd)
                qst_pre = os.stat(q_leaf, dir_fd=q_parent, follow_symlinks=False)
                if (fd_pre.st_dev != st.st_dev or fd_pre.st_ino != st.st_ino
                        or fd_pre.st_nlink != before_nlink
                        or (require_nlink_one and fd_pre.st_nlink != 1)
                        or receiver.object_key(fd_pre) != receiver.object_key(qst_pre)):
                    raise PruneError("UNSAFE_ENTRY")
                os.unlink(q_leaf, dir_fd=q_parent)
                freed = size if before_nlink == 1 else 0
                shared = 1 if before_nlink > 1 else 0
                if shared and unlinked_inodes is not None:
                    unlinked_inodes[ikey] = unlinked_inodes.get(ikey, 0) + 1
                if progress is not None:
                    progress["reclaimed_bytes"] += freed
                    progress["preserved_shared_links"] += shared
                    progress["files_unlinked"] += 1
                accounted = True
        except Exception:
            if not accounted:
                try:
                    if os.fstat(fd).st_nlink < before_nlink:
                        if before_nlink > 1 and unlinked_inodes is not None:
                            unlinked_inodes[ikey] = unlinked_inodes.get(ikey, 0) + 1
                        if progress is not None:
                            progress["reclaimed_bytes"] += (size if before_nlink == 1 else 0)
                            progress["preserved_shared_links"] += (1 if before_nlink > 1 else 0)
                            progress["files_unlinked"] += 1
                    elif not already_quarantined:
                        # Atomic no-replace rollback: NEVER overwrites a concurrently recreated pathname!
                        with contextlib.suppress(OSError):
                            renameat2_noreplace(q_parent, q_leaf, dir_fd, leaf)
                except OSError:
                    pass
            raise
        if os.fstat(fd).st_nlink != before_nlink - 1:
            raise PruneError("UNSAFE_ENTRY")
        os.fsync(q_parent)
        return freed, shared
    except PruneError:
        raise
    except OSError as exc:
        raise PruneError(map_os_error(exc)) from exc
    finally:
        os.close(fd)


def _remove_tree_pinned(dest_fd, dir_name, dest_dev, mount_id, guard, *,
                        expected_root_ino=None, allowed_paths=None, entry_identities=None,
                        progress=None, unlinked_inodes=None,
                        quarantine_dir_fd=None, quarantine_dir_ino=None):
    reclaimed, shared, entries_seen = 0, 0, 0

    def walk_remove(parent_fd, name, depth, rel_prefix="", expected_dir_ino=None):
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
                    or (depth > 0 and expected_dir_ino is not None and st.st_ino != expected_dir_ino)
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
                expected_ident = entry_identities.get(rel) if entry_identities is not None else None
                if entry_identities is not None and expected_ident is None:
                    raise PruneError("UNSAFE_ENTRY")
                if stat.S_ISDIR(est.st_mode):
                    if expected_ident is not None and (not expected_ident["is_dir"] or est.st_ino != expected_ident["ino"]):
                        raise PruneError("UNSAFE_ENTRY")
                    walk_remove(child_fd, leaf, depth + 1, rel,
                                expected_dir_ino=expected_ident["ino"] if expected_ident is not None else None)
                elif stat.S_ISREG(est.st_mode):
                    if expected_ident is not None and (expected_ident["is_dir"] or est.st_ino != expected_ident["ino"]):
                        raise PruneError("UNSAFE_ENTRY")
                    bytes_freed, shared_link = _unlink_file_pinned(
                        child_fd, leaf, dest_dev, mount_id,
                        expected_ino=expected_ident["ino"] if expected_ident is not None else None,
                        require_nlink_one=False, progress=progress,
                        unlinked_inodes=unlinked_inodes,
                        quarantine_dir_fd=quarantine_dir_fd if quarantine_dir_fd is not None else dest_fd,
                        quarantine_dir_ino=quarantine_dir_ino)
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
            raise PruneError(map_os_error(exc)) from exc

    walk_remove(dest_fd, dir_name, 0)
    return reclaimed, shared


def _prepare_candidate_for_retirement(guard, point, candidate_identity, file_pins, scratch_locks,
                                      survivor_records=(), unlinked_inodes=None):
    dest_fd, dest_dev, mount_id = guard._dest_fd, guard.dest_key[0], guard._mount_id
    _check_cancelled()
    guard.revalidate()
    scratch_locks.reverify()
    if survivor_records:
        revalidate_camera_survivors(guard, survivor_records, unlinked_inodes=unlinked_inodes)
    _, fresh_identity = _validate_point_tree_and_collect_inodes(dest_fd, point, dest_dev, mount_id, {})
    if (fresh_identity["point_obj_key"] != candidate_identity["point_obj_key"]
            or fresh_identity["receipt_obj_key"] != candidate_identity["receipt_obj_key"]
            or fresh_identity["allowed_paths"] != candidate_identity["allowed_paths"]
            or fresh_identity["entry_identities"] != candidate_identity["entry_identities"]):
        raise PruneError("UNSAFE_ENTRY")
    if _read_pins(dest_fd) != file_pins:
        raise PruneError("PLAN_MISMATCH")
    pst = os.stat(point["point_name"], dir_fd=dest_fd, follow_symlinks=False)
    rst = os.stat(point["receipt_name"], dir_fd=dest_fd, follow_symlinks=False)
    if (receiver.object_key(pst) != candidate_identity["point_obj_key"]
            or receiver.object_key(rst) != candidate_identity["receipt_obj_key"]):
        raise PruneError("UNSAFE_ENTRY")
    q_dir_name, q_fd, q_ino = open_quarantine_dir(dest_fd, dest_dev, mount_id)
    try:
        os.fsync(dest_fd)
        _write_prune_journal(dest_fd, {
            "version": 1, "run_id": point["run_id"], "manifest_sha256": point["manifest_sha256"],
            "point_ino": pst.st_ino, "receipt_ino": rst.st_ino, "phase": "retiring",
            "quarantine_dir": q_dir_name, "quarantine_dir_ino": q_ino,
            "allowed_paths": sorted(candidate_identity["allowed_paths"]),
            "entry_identities": candidate_identity["entry_identities"],
        })
        return {"fd": q_fd, "name": q_dir_name, "ino": q_ino}
    except Exception:
        os.close(q_fd)
        with contextlib.suppress(OSError):
            os.rmdir(q_dir_name, dir_fd=dest_fd)
        raise


def _cleanup_journal_if_unretired(dest_fd, point, candidate_identity, progress, q_ctx=None):
    if progress["retired"] or progress["files_unlinked"] > 0:
        return False
    run_id = point["run_id"]
    point_name, receipt_name = point["point_name"], point["receipt_name"]
    retiring_point = RETIRING_POINT_PREFIX + run_id
    retiring_receipt = RETIRING_RECEIPT_PREFIX + run_id + ".json"
    try:
        cur_names = set(os.listdir(dest_fd))
        if retiring_point in cur_names or retiring_receipt in cur_names:
            return False
        if point_name not in cur_names or receipt_name not in cur_names:
            return False
        pst = os.stat(point_name, dir_fd=dest_fd, follow_symlinks=False)
        rst = os.stat(receipt_name, dir_fd=dest_fd, follow_symlinks=False)
        if (receiver.object_key(pst) != candidate_identity["point_obj_key"]
                or receiver.object_key(rst) != candidate_identity["receipt_obj_key"]):
            return False
        if q_ctx is not None:
            if q_ctx["fd"] is not None:
                os.close(q_ctx["fd"])
                q_ctx["fd"] = None
            with contextlib.suppress(FileNotFoundError):
                os.rmdir(q_ctx["name"], dir_fd=dest_fd)
        _unlink_journal_if_present(dest_fd)
        return True
    except Exception:
        return False


def _retire_and_delete_point(guard, point, candidate_identity, file_pins, scratch_locks, progress,
                             survivor_records=(), unlinked_inodes=None, q_ctx=None):
    run_id = point["run_id"]
    point_name, receipt_name = point["point_name"], point["receipt_name"]
    retiring_point = RETIRING_POINT_PREFIX + run_id
    retiring_receipt = RETIRING_RECEIPT_PREFIX + run_id + ".json"
    dest_fd, dest_dev, mount_id = guard._dest_fd, guard.dest_key[0], guard._mount_id

    _check_cancelled()
    guard.revalidate()
    scratch_locks.reverify()
    if _read_pins(dest_fd) != file_pins:
        raise PruneError("PLAN_MISMATCH")
    pst = os.stat(point_name, dir_fd=dest_fd, follow_symlinks=False)
    rst = os.stat(receipt_name, dir_fd=dest_fd, follow_symlinks=False)
    if (receiver.object_key(pst) != candidate_identity["point_obj_key"]
            or receiver.object_key(rst) != candidate_identity["receipt_obj_key"]):
        raise PruneError("UNSAFE_ENTRY")

    try:
        with _defer_cancel():
            receiver.rename_exclusive(guard.dest_root, point_name, retiring_point,
                                      expected_parent_key=guard.dest_key,
                                      expected_obj_key=candidate_identity["point_obj_key"])
            progress["retired"] = True
        with _defer_cancel():
            receiver.rename_exclusive(guard.dest_root, receipt_name, retiring_receipt,
                                      expected_parent_key=guard.dest_key,
                                      expected_obj_key=candidate_identity["receipt_obj_key"])
    except Exception as exc:
        try:
            cur_names = set(os.listdir(dest_fd))
            if retiring_point in cur_names or retiring_receipt in cur_names:
                progress["retired"] = True
        except OSError:
            pass
        if isinstance(exc, PruneError):
            raise
        if isinstance(exc, receiver.ReceiverError):
            raise PruneError(exc.code) from exc
        raise PruneError(map_os_error(exc)) from exc

    q_fd = q_ctx["fd"] if q_ctx else dest_fd
    q_ino = q_ctx["ino"] if q_ctx else None
    _remove_tree_pinned(dest_fd, retiring_point, dest_dev, mount_id, guard,
                        expected_root_ino=pst.st_ino,
                        allowed_paths=candidate_identity["allowed_paths"],
                        entry_identities=candidate_identity["entry_identities"],
                        progress=progress, unlinked_inodes=unlinked_inodes,
                        quarantine_dir_fd=q_fd, quarantine_dir_ino=q_ino)
    _unlink_file_pinned(dest_fd, retiring_receipt, dest_dev, mount_id,
                        expected_ino=rst.st_ino, require_nlink_one=True,
                        progress=progress, quarantine_dir_fd=q_fd, quarantine_dir_ino=q_ino)
    if q_ctx is not None:
        if q_ctx["fd"] is not None:
            os.close(q_ctx["fd"])
            q_ctx["fd"] = None
        os.rmdir(q_ctx["name"], dir_fd=dest_fd)
    os.fsync(dest_fd)
    _unlink_journal_if_present(dest_fd)
    return {
        "run_id": run_id,
        "manifest_sha256": point["manifest_sha256"],
        "reclaimed_bytes": progress["reclaimed_bytes"],
        "preserved_shared_links": progress["preserved_shared_links"],
    }


def _emit_event(stream, payload):
    raw = framing.canonical_json(payload).decode("ascii")
    stream.write(raw if raw.endswith("\n") else raw + "\n")
    stream.flush()


def _read_parent_command(stream):
    raw = stream.readline(MAX_AUTH_LINE_BYTES + 1)
    if not raw:
        return {"command": "abort"}
    if len(raw) > MAX_AUTH_LINE_BYTES:
        raise PruneError("INVALID_ARGUMENT")
    try:
        parsed = framing.parse_strict_json(raw.encode("utf-8"))
    except (framing.FramingError, UnicodeError) as exc:
        raise PruneError("INVALID_ARGUMENT") from exc
    if not isinstance(parsed, dict) or parsed.get("command") not in ("retire", "abort", "finish", "revalidate_survivors"):
        raise PruneError("INVALID_ARGUMENT")
    return parsed


def _build_partial(code, plan_sha256, surviving_verified, deleted, failed, protected, remaining,
                   total_reclaimed, total_shared, mutated):
    preserved = [
        {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
         "reason": "protected"} for p in protected
    ] + [
        {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
         "reason": "aborted_after_prior_error"} for p in remaining
    ]
    return {
        "ok": False, "dry_run": False, "partial": True, "mutated": mutated,
        "automatic_deletion_enabled": False, "error_code": code,
        "plan_sha256": plan_sha256,
        "surviving_points_verified": surviving_verified,
        "deleted_points": deleted, "failed_points": failed,
        "preserved_points": preserved,
        "reclaimed_bytes": total_reclaimed,
        "preserved_shared_links": total_shared,
    }


def prune_points(dest_root, *, explicit_points=None, keep_last=None, keep_days=None,
                 older_than=None, pins=None, active_anchors=None, camera_scratch_dirs=None,
                 recover_retiring=False, verify_only=False, apply_changes=False,
                 authorize_each_point=False, apply_id=None, audit_dir=None, audit_run_lock_fd=None,
                 schedule_state_dir=None, schedule_fence_fd=None,
                 confirm_plan=None, now_ms=None, deadline=None, mount_witness=None,
                 event_stream=None, command_stream=None):
    if recover_retiring:
        if (any(x is not None for x in (explicit_points, keep_last, keep_days, older_than))
                or verify_only or authorize_each_point):
            raise PruneError("INVALID_ARGUMENT")
        if not apply_changes and any(x is not None for x in (
                apply_id, audit_dir, audit_run_lock_fd, schedule_state_dir, schedule_fence_fd)):
            raise PruneError("INVALID_ARGUMENT")
        if apply_changes and mount_witness is None:
            raise PruneError("MOUNT_WITNESS_REQUIRED")
        if apply_changes and (apply_id is None or audit_dir is None or audit_run_lock_fd is None
                              or schedule_state_dir is None or schedule_fence_fd is None):
            raise PruneError("ORCHESTRATOR_REQUIRED")
        caller_pins = _validate_id_list(pins)
        caller_anchors = _validate_id_list(active_anchors)
        with admission.DestinationGuard(
                dest_root, lock="exclusive" if apply_changes else "shared", min_free_bytes=0, min_free_inodes=0,
                deadline=deadline, mount_witness=mount_witness, require_private_root=True) as guard:
            coord_ctx = (AuditCoordinatorBinding(
                audit_dir, apply_id, audit_run_lock_fd, guard.dest_key[:2],
                schedule_state_dir=schedule_state_dir, schedule_fence_fd=schedule_fence_fd)
                         if apply_changes else contextlib.nullcontext(None))
            with coord_ctx as coordinator:
                return recover_retiring_points(
                    guard, apply_changes=bool(apply_changes),
                    camera_scratch_dirs=camera_scratch_dirs,
                    caller_pins=caller_pins,
                    caller_anchors=caller_anchors,
                    read_pins_fn=_read_pins,
                    coordinator=coordinator,
                    scrub_fn=_scrub_surviving_points,
                    remove_tree_fn=_remove_tree_pinned,
                    unlink_file_fn=_unlink_file_pinned,
                    unlink_journal_fn=_unlink_journal_if_present,
                )

    if apply_changes and verify_only:
        raise PruneError("INVALID_ARGUMENT")
    if authorize_each_point and not apply_changes:
        raise PruneError("INVALID_ARGUMENT")
    if not apply_changes and any(x is not None for x in (
            apply_id, audit_dir, audit_run_lock_fd, schedule_state_dir, schedule_fence_fd)):
        raise PruneError("INVALID_ARGUMENT")
    if apply_changes and not authorize_each_point:
        raise PruneError("ORCHESTRATOR_REQUIRED")
    if apply_changes and mount_witness is None:
        raise PruneError("MOUNT_WITNESS_REQUIRED")
    if apply_changes and (apply_id is None or audit_dir is None or audit_run_lock_fd is None
                          or schedule_state_dir is None or schedule_fence_fd is None):
        raise PruneError("ORCHESTRATOR_REQUIRED")
    if explicit_points is not None:
        if any(x is not None for x in (keep_last, keep_days, older_than)):
            raise PruneError("INVALID_ARGUMENT")
        if (not explicit_points or any(not isinstance(p, str) or not admission.RUN_ID_RE.fullmatch(p)
                                       for p in explicit_points)
                or len(set(explicit_points)) != len(explicit_points)):
            raise PruneError("INVALID_ARGUMENT")
        policy = None
    elif (verify_only or authorize_each_point) and all(x is None for x in (keep_last, keep_days, older_than)):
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
        if not camera_scratch_dirs:
            raise PruneError("SCRATCH_INSPECTION_REQUIRED")
    elif confirm_plan is not None:
        raise PruneError("INVALID_ARGUMENT")

    ev_out = event_stream if event_stream is not None else sys.stdout
    cmd_in = command_stream if command_stream is not None else sys.stdin
    if authorize_each_point and (
            getattr(cmd_in, "isatty", lambda: False)()
            or getattr(ev_out, "isatty", lambda: False)()):
        raise PruneError("ORCHESTRATOR_REQUIRED")

    with admission.DestinationGuard(
            dest_root, lock="exclusive" if needs_confirm else "shared", min_free_bytes=0, min_free_inodes=0,
            deadline=deadline, mount_witness=mount_witness, require_private_root=True) as guard, (
            AuditCoordinatorBinding(
                audit_dir, apply_id, audit_run_lock_fd, guard.dest_key[:2],
                schedule_state_dir=schedule_state_dir, schedule_fence_fd=schedule_fence_fd)
            if apply_changes else contextlib.nullcontext(None)) as coordinator:
        names = set(os.listdir(guard._dest_fd))
        if (PRUNE_JOURNAL_FILENAME in names or PRUNE_JOURNAL_TMP in names or PRUNE_JOURNAL_STAGE in names
                or any(n.startswith(QUARANTINE_DIR_PREFIX)
                       or n.startswith(RETIRING_POINT_PREFIX)
                       or n.startswith(RETIRING_RECEIPT_PREFIX)
                       for n in names)):
            raise PruneError("RETIRING_CLEANUP_REQUIRED")
        if any(n.startswith("pending-") for n in names):
            raise PruneError("INCOMPLETE_PUBLICATION")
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

            should_scrub = bool(candidates or ((verify_only or authorize_each_point) and protected))
            if should_scrub:
                surviving_verified, survivor_records = _scrub_surviving_points(guard, protected)
            else:
                surviving_verified, survivor_records = 0, []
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

            unlinked_inodes = {}
            if authorize_each_point:
                _emit_event(ev_out, {
                    "event": "preflight_ready",
                    "plan_sha256": plan_sha256,
                    "surviving_points_verified": surviving_verified,
                })
                if not candidates:
                    while True:
                        cmd = _read_parent_command(cmd_in)
                        if cmd["command"] == "revalidate_survivors":
                            _check_cancelled()
                            scratch_locks.reverify()
                            revalidate_camera_survivors(guard, survivor_records, unlinked_inodes=unlinked_inodes)
                            if _read_pins(guard._dest_fd) != file_pins:
                                raise PruneError("PLAN_MISMATCH")
                            _emit_event(ev_out, {"event": "survivors_revalidated"})
                            continue
                        if cmd["command"] in ("abort", "finish"):
                            break
                        raise PruneError("INVALID_ARGUMENT")
                    final = {
                        "ok": True, "dry_run": False, "automatic_deletion_enabled": False,
                        "plan_sha256": plan_sha256,
                        "surviving_points_verified": surviving_verified,
                        "deleted_points": [], "failed_points": [],
                        "preserved_points": [
                            {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                             "protection_reasons": p["protection_reasons"]} for p in protected
                        ],
                        "reclaimed_bytes": 0, "preserved_shared_links": 0,
                    }
                    _emit_event(ev_out, {"event": "final", "result": final})
                    return final

            deleted, failed = [], []
            total_reclaimed, total_shared = 0, 0
            oldest_first = list(reversed(candidates))
            for idx, point in enumerate(oldest_first):
                progress = {"reclaimed_bytes": 0, "preserved_shared_links": 0,
                            "files_unlinked": 0, "retired": False}
                retirement_started = False
                q_ctx = None
                try:
                    q_ctx = _prepare_candidate_for_retirement(
                        guard, point, candidate_identities[point["run_id"]],
                        file_pins, scratch_locks, survivor_records, unlinked_inodes)
                    if authorize_each_point:
                        _emit_event(ev_out, {
                            "event": "ready_for_point",
                            "run_id": point["run_id"],
                            "manifest_sha256": point["manifest_sha256"],
                        })
                        while True:
                            cmd = _read_parent_command(cmd_in)
                            if cmd["command"] == "revalidate_survivors":
                                _check_cancelled()
                                scratch_locks.reverify()
                                revalidate_camera_survivors(guard, survivor_records, unlinked_inodes=unlinked_inodes)
                                if _read_pins(guard._dest_fd) != file_pins:
                                    raise PruneError("PLAN_MISMATCH")
                                _emit_event(ev_out, {"event": "survivors_revalidated"})
                                continue
                            break
                        if cmd["command"] in ("abort", "finish"):
                            if not _cleanup_journal_if_unretired(
                                    guard._dest_fd, point, candidate_identities[point["run_id"]], progress, q_ctx):
                                raise PruneError("PRUNE_IO_FAILED")
                            remaining = oldest_first[idx:]
                            if deleted:
                                total_reclaimed = sum(d["reclaimed_bytes"] for d in deleted)
                                total_shared = sum(d["preserved_shared_links"] for d in deleted)
                                partial = _build_partial(
                                    "CANCELLED", plan_sha256, surviving_verified, deleted, failed,
                                    protected, remaining, total_reclaimed, total_shared, True)
                                _emit_event(ev_out, {"event": "final", "result": partial})
                                raise PruneError("CANCELLED", partial_result=partial)
                            final = {
                                "ok": True, "dry_run": False, "aborted": True,
                                "automatic_deletion_enabled": False,
                                "plan_sha256": plan_sha256,
                                "surviving_points_verified": surviving_verified,
                                "deleted_points": [], "failed_points": [],
                                "preserved_points": [
                                    {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                                     "protection_reasons": p["protection_reasons"]} for p in protected
                                ] + [
                                    {"run_id": p["run_id"], "manifest_sha256": p["manifest_sha256"],
                                     "protection_reasons": ["aborted_before_mutation"]} for p in remaining
                                ],
                                "reclaimed_bytes": 0, "preserved_shared_links": 0,
                            }
                            _emit_event(ev_out, {"event": "final", "result": final})
                            return final
                        if (cmd["command"] != "retire"
                                or cmd.get("run_id") != point["run_id"]
                                or cmd.get("manifest_sha256") != point["manifest_sha256"]
                                or cmd.get("apply_id") != apply_id
                                or cmd.get("plan_sha256") != plan_sha256):
                            raise PruneError("INVALID_ARGUMENT")
                        coordinator.verify_point_authorized(point["run_id"], point["manifest_sha256"])

                    retirement_started = True
                    outcome = _retire_and_delete_point(
                        guard, point, candidate_identities[point["run_id"]],
                        file_pins, scratch_locks, progress, survivor_records,
                        unlinked_inodes=unlinked_inodes, q_ctx=q_ctx)
                    with _defer_cancel():
                        deleted.append(outcome)
                        total_reclaimed = sum(d["reclaimed_bytes"] for d in deleted)
                        total_shared = sum(d["preserved_shared_links"] for d in deleted)
                    if authorize_each_point:
                        _emit_event(ev_out, {
                            "event": "point_deleted",
                            "point": outcome,
                            "reclaimed_bytes": total_reclaimed,
                            "preserved_shared_links": total_shared,
                        })
                except Exception as exc:
                    if getattr(exc, "partial_result", None) is not None:
                        raise
                    code = getattr(exc, "code", None)
                    if not isinstance(code, str):
                        code = map_os_error(exc) if isinstance(exc, OSError) else "PRUNE_IO_FAILED"
                    already_deleted = any(d["run_id"] == point["run_id"] for d in deleted)
                    total_reclaimed = sum(d["reclaimed_bytes"] for d in deleted)
                    total_shared = sum(d["preserved_shared_links"] for d in deleted)
                    unretired_cleaned = (not already_deleted and _cleanup_journal_if_unretired(
                        guard._dest_fd, point, candidate_identities[point["run_id"]], progress, q_ctx))
                    if q_ctx is not None and q_ctx["fd"] is not None:
                        with contextlib.suppress(OSError):
                            os.close(q_ctx["fd"])
                        q_ctx["fd"] = None
                    if retirement_started and not already_deleted and not unretired_cleaned:
                        total_reclaimed += progress["reclaimed_bytes"]
                        total_shared += progress["preserved_shared_links"]
                        failed.append({"run_id": point["run_id"], "manifest_sha256": point["manifest_sha256"],
                                       "error_code": code, "retired": progress["retired"],
                                       "files_unlinked": progress["files_unlinked"]})
                        remaining = oldest_first[idx + 1:]
                    elif not retirement_started or unretired_cleaned:
                        remaining = oldest_first[idx:]
                    else:
                        remaining = oldest_first[idx + 1:]
                    mutated = bool(deleted or progress["retired"] or progress["files_unlinked"] > 0)
                    partial = _build_partial(
                        code, plan_sha256, surviving_verified, deleted, failed,
                        protected, remaining, total_reclaimed, total_shared, mutated)
                    if authorize_each_point:
                        with contextlib.suppress(Exception):
                            _emit_event(ev_out, {"event": "final", "result": partial})
                    raise PruneError(code, partial_result=partial) from exc

            final = {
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
            if authorize_each_point:
                _emit_event(ev_out, {"event": "final", "result": final})
            return final
