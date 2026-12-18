"""Command-line orchestration for verified camera backup points."""

import argparse
import hashlib
import importlib.resources
import io
import os
import re
import secrets
import signal
import stat
import sys
import threading
import time
import zipfile

from . import (
    admission,
    camera_contract,
    framing,
    prune,
    receiver,
    restore_merge,
    restore_stage,
    source,
    transport,
)

MODULES = sorted(("__init__.py", "__main__.py", "camera_contract.py", "framing.py",
                  "admission.py", "source.py", "receiver.py", "transport.py",
                  "dispatch_ssh.py", "restore_stage.py", "restore_merge.py",
                  "prune_coordinator.py", "prune_scratch.py", "prune.py", "cli.py"))


class CliError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise CliError("INVALID_ARGUMENT")


def _nonnegative(value):
    try:
        number = int(value)
        if number < 0:
            raise ValueError
        return number
    except ValueError:
        raise argparse.ArgumentTypeError("invalid integer") from None


def _positive(value):
    number = _nonnegative(value)
    if not number:
        raise argparse.ArgumentTypeError("invalid integer")
    return number


def _dest_options(parser):
    parser.add_argument("--dest", required=True)


def _capacity_options(parser):
    parser.add_argument("--min-free-bytes", type=_nonnegative,
                        default=admission.DEFAULT_MIN_FREE_BYTES)
    parser.add_argument("--min-free-inodes", type=_nonnegative,
                        default=admission.DEFAULT_MIN_FREE_INODES)
    parser.add_argument("--max-allocated-bytes", type=_nonnegative)
    parser.add_argument("--wall-seconds", type=_positive, default=7200)
    parser.add_argument("--mount-witness-file")
    parser.add_argument("--check-quota", action="store_true")
    parser.add_argument("--allow-unknown-quota", action="store_true")


def _parser():
    parser = Parser(prog="raw_camera_backup")
    commands = parser.add_subparsers(dest="command", required=True, parser_class=Parser)
    backup = commands.add_parser("backup")
    sources = backup.add_mutually_exclusive_group(required=True)
    sources.add_argument("--source-dir")
    sources.add_argument("--source-ssh")
    for option in ("remote-command", "identity-file", "host-key-alias", "known-hosts"):
        backup.add_argument("--" + option)
    backup.add_argument("--forced-command", action="store_true")
    backup.add_argument("--port", type=_positive)
    backup.add_argument("--batch", action="store_true", default=None)
    backup.add_argument("--connect-timeout", type=_positive, default=10)
    _dest_options(backup)
    backup.add_argument("--mode", choices=("auto", "full", "bind", "incremental"), default="auto")
    backup.add_argument("--base-point")
    backup.add_argument("--dry-run", action="store_true")
    backup.add_argument("--allow-removals", action="store_true")
    backup.add_argument("--min-free-bytes", type=_nonnegative,
                        default=admission.DEFAULT_MIN_FREE_BYTES)
    backup.add_argument("--min-free-inodes", type=_nonnegative,
                        default=admission.DEFAULT_MIN_FREE_INODES)
    backup.add_argument("--max-allocated-bytes", type=_nonnegative)
    backup.add_argument("--max-files", type=_positive, default=source.DEFAULT_MAX_FILES)
    backup.add_argument("--max-bytes", type=_nonnegative, default=source.DEFAULT_MAX_BYTES)
    backup.add_argument("--wall-seconds", type=_positive, default=7200)
    backup.add_argument("--mount-witness-file")
    backup.add_argument("--check-quota", action="store_true")
    backup.add_argument("--allow-unknown-quota", action="store_true")
    backup.add_argument("--registry-file")
    verify = commands.add_parser("verify")
    _dest_options(verify)
    select = verify.add_mutually_exclusive_group()
    select.add_argument("--point")
    select.add_argument("--all", action="store_true")
    verify.add_argument("--metadata-only", action="store_true")
    status = commands.add_parser("status")
    _dest_options(status)
    recover = commands.add_parser("recover-publication")
    _dest_options(recover)
    recover.add_argument("--point")
    rstage = commands.add_parser("restore-stage")
    _dest_options(rstage)
    rstage.add_argument("--scratch", required=True)
    rstage.add_argument("--point")
    _capacity_options(rstage)
    rstage.add_argument("--max-files", type=_positive, default=receiver.DEFAULT_MAX_FILES)
    rstage.add_argument("--max-bytes", type=_nonnegative, default=receiver.DEFAULT_MAX_BYTES)
    rverify = commands.add_parser("restore-verify")
    rverify.add_argument("--scratch", required=True)
    rverify.add_argument("--metadata-only", action="store_true")
    rverify.add_argument("--wall-seconds", type=_positive, default=7200)
    mpreview = commands.add_parser("merge-preview")
    mpreview.add_argument("--scratch", required=True)
    mpreview.add_argument("--target", required=True)
    mpreview.add_argument("--summary-only", action="store_true")
    mpreview.add_argument("--wall-seconds", type=_positive, default=7200)
    mapply = commands.add_parser("merge-apply")
    mapply.add_argument("--scratch", required=True)
    mapply.add_argument("--target", required=True)
    mapply.add_argument("--confirm-plan")
    _capacity_options(mapply)
    pprune = commands.add_parser("prune")
    _dest_options(pprune)
    pprune.add_argument("--point", action="append", dest="points")
    pprune.add_argument("--keep-last", type=_positive)
    pprune.add_argument("--keep-days", type=_positive)
    pprune.add_argument("--older-than")
    pprune.add_argument("--pin", action="append", dest="pins")
    pprune.add_argument("--active-anchor", action="append", dest="active_anchors")
    pprune.add_argument("--camera-scratch-dir", action="append", dest="camera_scratch_dirs")
    pprune.add_argument("--recover-retiring", action="store_true")
    pprune.add_argument("--verify-only", action="store_true")
    pprune.add_argument("--apply", action="store_true")
    pprune.add_argument("--confirm-plan")
    pprune.add_argument("--authorize-each-point", action="store_true")
    pprune.add_argument("--apply-id")
    pprune.add_argument("--audit-dir")
    pprune.add_argument("--audit-run-lock-fd", type=_positive)
    pprune.add_argument("--schedule-state-dir")
    pprune.add_argument("--schedule-fence-fd", type=_positive)
    pprune.add_argument("--now")
    pprune.add_argument("--wall-seconds", type=_positive, default=7200)
    pprune.add_argument("--mount-witness-file")
    bundle = commands.add_parser("bundle")
    bundle.add_argument("--output", required=True)
    commands.add_parser("source-serve")
    return parser


def _read_bounded(path, *, private=False, limit=framing.DEFAULT_MAX_METADATA_JSON):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_size > limit or
                (private and (st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o600
                              or st.st_nlink != 1))):
            raise CliError("INVALID_INPUT")
        chunks, size = [], 0
        while True:
            chunk = os.read(fd, min(65536, limit + 1 - size))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
            if size > limit:
                raise CliError("INVALID_INPUT")
        return b"".join(chunks)
    finally:
        os.close(fd)


def _prior_bytes(guard, point, filename):
    fd = os.open(point["point_name"], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
                 | os.O_CLOEXEC, dir_fd=guard._dest_fd)
    try:
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
            raise CliError("DESTINATION_CHANGED")
        return admission.DestinationGuard._read_private(fd, filename,
                                                         framing.DEFAULT_MAX_METADATA_JSON)
    finally:
        os.close(fd)


def _selected(points, run_id=None):
    if run_id is not None:
        if not admission.RUN_ID_RE.fullmatch(run_id):
            raise CliError("BASE_POINT_NOT_FOUND")
        for point in points:
            if point["run_id"] == run_id:
                return point
        raise CliError("BASE_POINT_NOT_FOUND")
    return points[-1] if points else None


def _session(args, deadline):
    if args.source_dir:
        provenance = None
        if args.registry_file:
            provenance = camera_contract.project_camera_registry(
                framing.parse_strict_json(_read_bounded(args.registry_file)))
        return transport.LocalSourceSession(args.source_dir, provenance=provenance,
                                            max_files=args.max_files, max_bytes=args.max_bytes,
                                            deadline=deadline)
    if args.registry_file:
        raise CliError("INVALID_ARGUMENT")
    return transport.SshSourceSession(
        args.source_ssh, remote_command=args.remote_command, forced_command=args.forced_command,
        identity_file=args.identity_file, host_key_alias=args.host_key_alias,
        known_hosts_file=args.known_hosts, port=args.port, batch_mode=args.batch,
        connect_timeout=args.connect_timeout, deadline=deadline)


def _check_no_overlap(source_dir, dest_dir):
    src, dst = os.path.realpath(source_dir), os.path.realpath(dest_dir)
    if not os.path.isdir(src) or not os.path.isdir(dst):
        raise CliError("INVALID_INPUT")
    if (src == dst or dst.startswith(src.rstrip("/") + "/")
            or src.startswith(dst.rstrip("/") + "/")):
        raise CliError("SOURCE_DEST_OVERLAP")
    def ancestors(path):
        keys = set()
        while True:
            st = os.stat(path)
            keys.add((st.st_dev, st.st_ino))
            parent = os.path.dirname(path)
            if parent == path:
                return keys
            path = parent
    try:
        src_st, dst_st = os.stat(src), os.stat(dst)
        if ((src_st.st_dev, src_st.st_ino) in ancestors(dst)
                or (dst_st.st_dev, dst_st.st_ino) in ancestors(src)):
            raise CliError("SOURCE_DEST_OVERLAP")
        src_dev, src_fs = admission.mount_relative_path(src)
        dst_dev, dst_fs = admission.mount_relative_path(dst)
        if src_dev == dst_dev and (src_fs == dst_fs
                or dst_fs.startswith(src_fs.rstrip("/") + "/")
                or src_fs.startswith(dst_fs.rstrip("/") + "/")):
            raise CliError("SOURCE_DEST_OVERLAP")
    except OSError as exc:
        raise CliError("INVALID_INPUT") from exc


def _with_wall_timeout(wall_seconds, fn):
    if threading.current_thread() is not threading.main_thread():
        return fn()
    previous = signal.getsignal(signal.SIGALRM)
    timer = signal.getitimer(signal.ITIMER_REAL)
    start = time.monotonic()

    def expired(signum, frame):
        raise CliError("DEADLINE_EXCEEDED")

    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, min(wall_seconds, timer[0]) if timer[0]
                     else wall_seconds)
    try:
        return fn()
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        if timer[0]:
            signal.setitimer(signal.ITIMER_REAL, max(0.000001, timer[0] -
                                                     (time.monotonic() - start)), timer[1])


def _witness_arg(args):
    if not args.mount_witness_file:
        return None
    parsed = framing.parse_strict_json(_read_bounded(args.mount_witness_file, private=True,
                                                     limit=65536))
    if not isinstance(parsed, dict):
        raise admission.AdmissionError("MOUNT_WITNESS_MISMATCH")
    return parsed


def _backup(args):
    return _with_wall_timeout(args.wall_seconds, lambda: _backup_impl(args))


def _backup_impl(args):
    if args.source_dir:
        _check_no_overlap(args.source_dir, args.dest)
    deadline = time.monotonic() + args.wall_seconds
    witness = _witness_arg(args)
    with admission.DestinationGuard(
            args.dest, min_free_bytes=args.min_free_bytes, min_free_inodes=args.min_free_inodes,
            max_allocated_bytes=args.max_allocated_bytes, deadline=deadline,
            mount_witness=witness, check_quota=args.check_quota,
            allow_unknown_quota=args.allow_unknown_quota,
            require_private_root=True, lock=not args.dry_run) as guard:
        guard.check_space()
        guard.check_quota()
        guard.scan_usage()
        inspected = guard.inspect_points()
        if inspected["corrupt"]:
            raise CliError("INTEGRITY")
        if inspected["incomplete_publications"]:
            raise CliError("INCOMPLETE_PUBLICATION")
        points = inspected["verified"]
        published_seq = max((point["published_seq"] for point in points), default=0) + 1
        latest = points[-1] if points else None
        latest_dir = os.path.join(args.dest, latest["point_name"]) if latest else None
        selected = _selected(points, args.base_point)
        mode = args.mode
        if mode == "auto":
            mode = ("full" if selected is None else
                    "incremental" if selected["has_source_index"] else "bind")
        if mode in ("bind", "incremental") and selected is None:
            raise CliError("BASE_POINT_NOT_FOUND")
        if mode == "incremental" and not selected["has_source_index"]:
            raise CliError("SOURCE_INDEX_MISSING")
        if mode == "full":
            selected = None
        base_id = selected["run_id"] if selected else None
        base_dir = os.path.join(args.dest, selected["point_name"]) if selected else None
        prior = (_prior_bytes(guard, selected, "source-index.json" if mode == "incremental"
                              else "expected.json") if selected else b"")
        with _session(args, deadline) as session:
            session.ready()
            if args.dry_run:
                plan = session.plan(mode, prior)
                if latest:
                    if selected is None or selected["run_id"] != latest["run_id"]:
                        latest_plan = session.plan("bind", _prior_bytes(guard, latest,
                                                                       "expected.json"))
                    else:
                        latest_plan = plan
                    if latest_plan["removed_count"] and not args.allow_removals:
                        session.finish()
                        raise CliError("SOURCE_FILES_REMOVED")
                session.finish()
                return {"ok": True, "dry_run": True, "resolved_mode": mode,
                        "base_run_id": base_id, "plan": plan, "allocation": guard.stats}
            run_id = secrets.token_hex(16)
            staging = "pending-" + run_id
            result = receiver.receive_incremental(
                session.request(mode, run_id, prior), args.dest, staging, run_id,
                base_point=base_dir, shrink_reference_point=latest_dir,
                allow_removals=args.allow_removals, guard=guard.charge,
                max_files=args.max_files, max_bytes=args.max_bytes)
            session.finish()
        guard.scan_usage()
        guard.check_space()
        guard.revalidate()
        manifest, index = result["manifest"], result["source_index"]
        receipt = {
            "version": 1, "status": "VERIFIED_RAW_CAMERA_POINT", "run_id": run_id,
            "base_run_id": base_id, "mode": mode, "files": len(manifest["files"]),
            "bytes": sum(item["size"] for item in manifest["files"]),
            "reused_files": result["reused_files"], "transferred_files": result["transferred_files"],
            "transferred_bytes": result["transferred_bytes"], "removed_files": result["removed_files"],
            "payload_files_opened": index["stats"]["payload_files_opened"],
            "source_payload_bytes_read": index["stats"]["source_payload_bytes_read"],
            "manifest_sha256": result["expected_sha256"],
            "source_index_sha256": result["source_index_sha256"],
            "published_ns": time.time_ns(),
            "published_seq": published_seq,
            "inventory_ns": manifest["inventory_ns"],
            "hardlink_semantics": "shared_inodes_update_nlink_and_ctime_only_bytes_and_mtime_preserved",
            "historical_upload_completion": False, "schedule_enabled": False,
        }
        publication = receiver.publish_point(args.dest, staging, run_id, receipt,
                                               guard=guard.charge, expected_dest_key=guard.dest_key)
        return {"ok": True, "receipt": receipt, "publication": publication,
                "allocation": guard.stats}


def _readonly_guard(args):
    return admission.DestinationGuard(args.dest, lock="shared", min_free_bytes=0, min_free_inodes=0,
                                      require_private_root=True)


def _verify(args):
    with _readonly_guard(args) as guard:
        inspected = guard.inspect_points()
        points = inspected["verified"]
        problems = inspected["corrupt"] + inspected["incomplete_publications"]
        if (args.point is None and problems) or (
                args.point is not None and any(item["run_id"] == args.point for item in problems)):
            raise CliError("INTEGRITY")
        if args.all:
            if not points:
                raise CliError("BASE_POINT_NOT_FOUND")
            chosen = points
        else:
            point = _selected(points, args.point)
            if point is None:
                raise CliError("BASE_POINT_NOT_FOUND")
            chosen = [point]
        results = []
        for point in chosen:
            result = receiver.verify_point(os.path.join(args.dest, point["point_name"]),
                                           guard=guard.charge,
                                           check_hashes=not args.metadata_only)
            if (result["manifest_sha256"] != point["manifest_sha256"]
                    or result["run_id"] != point["run_id"]):
                raise CliError("INTEGRITY")
            if point["has_source_index"]:
                raw = _prior_bytes(guard, point, "source-index.json")
                if hashlib.sha256(raw).hexdigest() != point["source_index_sha256"]:
                    raise CliError("INTEGRITY")
            results.append(result)
        return {"ok": True, "verified_points": results, "hashes_verified": not args.metadata_only}


def _status(args):
    with _readonly_guard(args) as guard:
        guard.scan_usage()
        inspected = guard.inspect_points()
        points = inspected["verified"]
        latest = points[-1] if points else None
        age = max(0, (time.time_ns() - latest["inventory_ns"]) // 10**9) if latest else None
        return {"ok": True, "verified_point_count": len(points), "latest_point": latest,
                "corrupt_points": inspected["corrupt"],
                "incomplete_publications": inspected["incomplete_publications"],
                "retiring_points": inspected.get("retiring", []),
                "rpo_age_seconds": age, "pending_dirs": guard.stats["pending_dirs"],
                "allocation": guard.stats,
                "bitrot_scrub_note": "routine_incremental_reuses_hashes_run_verify_for_full_readback_scrub",
                "schedule_enabled": False}


def _recover(args):
    with admission.DestinationGuard(args.dest, lock=True, min_free_bytes=0, min_free_inodes=0,
                                    require_private_root=True) as guard:
        inspected = guard.inspect_points()
        if inspected["corrupt"]:
            raise CliError("INTEGRITY")
        targets = [item for item in inspected["incomplete_publications"]
                   if args.point is None or item["run_id"] == args.point]
        if not targets:
            raise CliError("NO_INCOMPLETE_PUBLICATION")
        recovered = []
        for item in targets:
            result = receiver.verify_point(os.path.join(args.dest, item["point_name"]),
                                           guard=guard.charge, check_hashes=True)
            if result["manifest_sha256"] != item["manifest_sha256"]:
                raise CliError("INTEGRITY")
            guard.revalidate()
            receiver.rename_exclusive(args.dest, item["pending_receipt_name"], item["receipt_name"],
                                      expected_parent_key=guard.dest_key)
            recovered.append({key: item[key] for key in ("run_id", "point_name", "receipt_name")}
                             | {"files": result["files"], "bytes": result["bytes"]})
        return {"ok": True, "recovered": recovered}


def _bundle(args):
    root = importlib.resources.files("raw_camera_backup")
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        entries = {"raw_camera_backup/" + name: root.joinpath(name).read_bytes() for name in MODULES}
        entries["__main__.py"] = (b"import sys\nfrom raw_camera_backup.cli import main\n"
                                   b"sys.exit(main())\n")
        for name, data in sorted(entries.items()):
            info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100600 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    data = output.getvalue()
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                 0o600)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if not written:
                raise CliError("WRITE_FAILED")
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    parent = os.open(os.path.dirname(os.path.abspath(args.output)),
                     os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    return {"ok": True, "output": args.output, "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(), "modules": MODULES}


def _restore_stage(args):
    def run():
        deadline = time.monotonic() + args.wall_seconds
        return restore_stage.stage_restore(
            args.dest, args.scratch, point=args.point,
            min_free_bytes=args.min_free_bytes, min_free_inodes=args.min_free_inodes,
            max_allocated_bytes=args.max_allocated_bytes, max_files=args.max_files,
            max_bytes=args.max_bytes, deadline=deadline, mount_witness=_witness_arg(args),
            check_quota=args.check_quota, allow_unknown_quota=args.allow_unknown_quota,
        )
    return _with_wall_timeout(args.wall_seconds, run)


def _restore_verify(args):
    def run():
        deadline = time.monotonic() + args.wall_seconds
        result = restore_stage.verify_scratch_restore(
            args.scratch, check_hashes=not args.metadata_only, deadline=deadline,
        )
        return {
            "ok": True, "run_id": result["run_id"], "restore_id": result["restore_id"],
            "point_name": result["point_name"], "manifest_sha256": result["manifest_sha256"],
            "files": result["files"], "bytes": result["bytes"],
            "hashes_verified": result["hashes_verified"],
            "nlink_one_verified": result["nlink_one_verified"],
        }
    return _with_wall_timeout(args.wall_seconds, run)


def _merge_preview(args):
    def run():
        deadline = time.monotonic() + args.wall_seconds
        return restore_merge.preview_merge(
            args.scratch, args.target, summary_only=args.summary_only, deadline=deadline,
        )
    return _with_wall_timeout(args.wall_seconds, run)


def _merge_apply(args):
    def run():
        deadline = time.monotonic() + args.wall_seconds
        return restore_merge.apply_merge(
            args.scratch, args.target, confirm_plan=args.confirm_plan,
            min_free_bytes=args.min_free_bytes, min_free_inodes=args.min_free_inodes,
            max_allocated_bytes=args.max_allocated_bytes, deadline=deadline,
            mount_witness=_witness_arg(args), check_quota=args.check_quota,
            allow_unknown_quota=args.allow_unknown_quota,
        )
    return _with_wall_timeout(args.wall_seconds, run)


def _prune(args):
    if (args.apply or args.verify_only or args.authorize_each_point) and args.now is not None:
        raise CliError("INVALID_ARGUMENT")

    def run():
        deadline = time.monotonic() + args.wall_seconds
        now_ms = prune.parse_canonical_iso_ms(args.now) if args.now is not None else None
        prev_handlers = {}
        prune.reset_cancel_state()
        if threading.current_thread() is threading.main_thread():
            def on_cancel(signum, frame):
                prune.request_cancel()
            for sig in (signal.SIGTERM, signal.SIGINT):
                prev_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, on_cancel)
        try:
            return prune.prune_points(
                args.dest, explicit_points=args.points, keep_last=args.keep_last,
                keep_days=args.keep_days, older_than=args.older_than, pins=args.pins,
                active_anchors=args.active_anchors, camera_scratch_dirs=args.camera_scratch_dirs,
                recover_retiring=args.recover_retiring, verify_only=args.verify_only,
                apply_changes=args.apply, authorize_each_point=args.authorize_each_point,
                apply_id=args.apply_id, audit_dir=args.audit_dir,
                audit_run_lock_fd=args.audit_run_lock_fd,
                schedule_state_dir=args.schedule_state_dir,
                schedule_fence_fd=args.schedule_fence_fd,
                confirm_plan=args.confirm_plan, now_ms=now_ms, deadline=deadline,
                mount_witness=_witness_arg(args),
            )
        finally:
            prune.reset_cancel_state()
            for sig, prev in prev_handlers.items():
                signal.signal(sig, prev)
    return _with_wall_timeout(args.wall_seconds, run)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    old_umask = os.umask(0o077)
    streamed = False
    try:
        if args and args[0] == "source-serve":
            from . import dispatch_ssh
            return dispatch_ssh.main(args[1:])
        parsed = _parser().parse_args(args)
        streamed = parsed.command == "prune" and bool(getattr(parsed, "authorize_each_point", False))
        result = {"backup": _backup, "verify": _verify, "status": _status,
                  "recover-publication": _recover, "restore-stage": _restore_stage,
                  "restore-verify": _restore_verify, "merge-preview": _merge_preview,
                  "merge-apply": _merge_apply, "prune": _prune,
                  "bundle": _bundle}[parsed.command](parsed)
        if not streamed:
            sys.stdout.write(framing.canonical_json(result).decode("ascii"))
        return 0
    except Exception as exc:
        partial = getattr(exc, "partial_result", None)
        if isinstance(partial, dict) and not streamed:
            sys.stdout.write(framing.canonical_json(partial).decode("ascii"))
        code = getattr(exc, "code", "OPERATION_FAILED")
        if not isinstance(code, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", code):
            code = "OPERATION_FAILED"
        sys.stderr.write(framing.canonical_json({"ok": False, "code": code}).decode("ascii"))
        return 1
    finally:
        os.umask(old_umask)
