"""Focused hardening regressions for raw_camera_backup prune and retiring recovery."""

import contextlib
import fcntl
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from raw_camera_backup import cli, framing, prune, prune_scratch


class PruneHardeningTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        os.chmod(self.root, 0o700)
        self.source = self.root / "source"
        self.dest = self.root / "dest"
        self.scratch = self.root / "scratch"
        self.audit_dir = self.root / "audit"
        self.witness_dir = self.root / "witness"
        self.sched_dir = self.root / "sched"
        for d in (self.source, self.dest, self.scratch, self.audit_dir, self.witness_dir, self.sched_dir):
            d.mkdir(mode=0o700)
        self.sched_fd = os.open(str(self.sched_dir), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(self.sched_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        dfd = os.open(str(self.dest), os.O_RDONLY | os.O_DIRECTORY)
        try:
            self.witness = {k: v for k, v in cli.admission.find_mount_for_fd(dfd).items()
                            if k in ("mount_point", "root", "fs_type", "source", "major_minor")}
        finally:
            os.close(dfd)
        self.witness_file = self.witness_dir / "witness.json"
        self.witness_file.write_bytes(framing.canonical_json(self.witness))
        os.chmod(self.witness_file, 0o600)
        self.frames = [f"2025/01/0{i + 1}/cam_2025010{i + 1}000000.jpg" for i in range(4)]

    def tearDown(self):
        with contextlib.suppress(OSError):
            os.close(self.sched_fd)
        self.temp.cleanup()

    def write_frame(self, rel, data):
        target = self.source / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    def call(self, *args, success=True):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(list(args))
        self.assertEqual(rc, 0 if success else 1, f"stdout={out.getvalue()} stderr={err.getvalue()}")
        return (json.loads(out.getvalue()) if out.getvalue() else None,
                json.loads(err.getvalue()) if err.getvalue() else None)

    def backup(self, *extra):
        out, _ = self.call("backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                           "--min-free-bytes", "0", "--min-free-inodes", "0", *extra)
        return out["receipt"]["run_id"]

    @contextlib.contextmanager
    def audit_coordinator(self):
        aid = str(uuid.uuid4())
        ast = os.stat(self.audit_dir)
        identity = {
            "dev": str(ast.st_dev), "ino": str(ast.st_ino),
            "uid": int(ast.st_uid), "mode": stat.S_IMODE(ast.st_mode),
        }
        lock_path = self.audit_dir / f".retention-apply-{aid}.lock"
        reserve_path = self.audit_dir / f".retention-audit-{aid}.reserve"
        lfd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        fcntl.flock(lfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rfd = os.open(str(reserve_path), os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(rfd, os.urandom(prune_scratch.MAX_AUDIT_LEDGER_BYTES))
            os.fsync(rfd)
        finally:
            os.close(rfd)

        def write_checkpoint(run_id, manifest_sha256):
            ledger = {
                "version": 1,
                "root_identity": identity,
                "records": [{
                    "apply_id": aid,
                    "status": "in_progress",
                    "scopes": [{
                        "category": "raw_camera_media",
                        "pending_point": {"point_id": run_id, "manifest_sha256": manifest_sha256},
                        "planned_candidates": [{"point_id": run_id, "manifest_sha256": manifest_sha256}],
                    }],
                }],
            }
            tmp = self.audit_dir / f"retention-audit.{uuid.uuid4()}.tmp"
            tmp.write_bytes(framing.canonical_json(ledger))
            tmp.chmod(0o600)
            os.replace(tmp, self.audit_dir / "retention-audit.json")

        try:
            yield aid, str(self.audit_dir), lfd, write_checkpoint
        finally:
            os.close(lfd)
            with contextlib.suppress(OSError):
                lock_path.unlink()
            with contextlib.suppress(OSError):
                reserve_path.unlink()

    def call_recover(self, *args, success=True, include_coordinator=True):
        if not include_coordinator:
            return self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             "--mount-witness-file", str(self.witness_file), *args, success=success)
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            jpath = self.dest / prune.PRUNE_JOURNAL_FILENAME
            rid, rsha = None, None
            if jpath.exists():
                try:
                    jobj = json.loads(jpath.read_bytes())
                    if isinstance(jobj, dict) and jobj.get("phase") == "retiring":
                        rid, rsha = jobj.get("run_id"), jobj.get("manifest_sha256")
                except (OSError, ValueError):
                    pass
            write_checkpoint(rid or "0" * 32, rsha or "0" * 64)
            return self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             "--apply-id", aid, "--audit-dir", adir, "--audit-run-lock-fd", str(lfd),
                             "--schedule-state-dir", str(self.sched_dir), "--schedule-fence-fd", str(self.sched_fd),
                             "--mount-witness-file", str(self.witness_file), *args, success=success)

    def _stage_retiring_point(self, run_id, *, with_qdir=False):
        pt = self.dest / f"point-{run_id}"
        rc = self.dest / f"receipt-{run_id}.json"
        pt_st, rc_st = pt.stat(), rc.stat()
        rc_obj = json.loads(rc.read_text())
        allowed, identities = [], {}
        for wr, ds, fs_list in os.walk(pt):
            rb = os.path.relpath(wr, pt)
            for nm in ds:
                rl = nm if rb == "." else f"{rb}/{nm}"
                allowed.append(rl)
                identities[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": True}
            for nm in fs_list:
                rl = nm if rb == "." else f"{rb}/{nm}"
                allowed.append(rl)
                identities[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": False}
        pt.rename(self.dest / f"retiring-point-{run_id}")
        jdoc = {
            "version": 1, "run_id": run_id, "manifest_sha256": rc_obj["manifest_sha256"],
            "point_ino": pt_st.st_ino, "receipt_ino": rc_st.st_ino, "phase": "retiring",
            "allowed_paths": sorted(allowed), "entry_identities": identities,
        }
        q_dir_path = None
        if with_qdir:
            q_name = f"{prune.QUARANTINE_DIR_PREFIX}{'b' * 32}.d"
            q_dir_path = self.dest / q_name
            q_dir_path.mkdir(mode=0o700)
            jdoc["quarantine_dir"] = q_name
            jdoc["quarantine_dir_ino"] = os.stat(q_dir_path).st_ino
        jpath = self.dest / prune.PRUNE_JOURNAL_FILENAME
        jpath.write_bytes(framing.canonical_json(jdoc))
        os.chmod(jpath, 0o600)
        return identities, q_dir_path

    def test_exact_integer_iso_parsing_and_destination_lock_hierarchy(self):
        self.write_frame(self.frames[0], b"A" * 100)
        p1 = self.backup()
        self.write_frame(self.frames[1], b"B" * 200)
        self.backup()

        self.assertEqual(prune.parse_canonical_iso_ms("2004-09-18T13:12:28.120Z"), 1095513148120)

        dest_ex = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY); "
             "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); print('locked', flush=True); sys.stdin.read()",
             str(self.dest)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(dest_ex.stdout.readline().strip(), "locked")
            _, err_st = self.call("status", "--dest", str(self.dest), success=False)
            self.assertEqual(err_st["code"], "DESTINATION_BUSY")
            _, err_vf = self.call("verify", "--dest", str(self.dest), "--all", success=False)
            self.assertEqual(err_vf["code"], "DESTINATION_BUSY")
        finally:
            dest_ex.stdin.close()
            dest_ex.wait(timeout=5)
            dest_ex.stdout.close()
            dest_ex.stderr.close()

        dest_sh = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY); "
             "fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB); print('shared', flush=True); sys.stdin.read()",
             str(self.dest)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(dest_sh.stdout.readline().strip(), "shared")
            self.write_frame(self.frames[0], b"SH" * 50)
            p3 = self.backup()
            self.assertTrue((self.dest / f"point-{p3}").exists())
            plan_sh, _ = self.call("prune", "--dest", str(self.dest), "--point", p1)
            with self.audit_coordinator() as (aid, adir, lfd, _):
                with self.assertRaises(cli.admission.AdmissionError) as cm_busy:
                    prune.prune_points(
                        str(self.dest), explicit_points=[p1], apply_changes=True, authorize_each_point=True,
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                        confirm_plan=plan_sh["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                        mount_witness=self.witness, event_stream=io.StringIO(), command_stream=io.StringIO(),
                    )
            self.assertEqual(cm_busy.exception.code, "DESTINATION_BUSY")
        finally:
            dest_sh.stdin.close()
            dest_sh.wait(timeout=5)
            dest_sh.stdout.close()
            dest_sh.stderr.close()

    def test_pending_dirs_survivor_directory_membership_and_receipt_tampering_fail_closed(self):
        self.write_frame(self.frames[0], b"A" * 100)
        p1 = self.backup()
        self.write_frame(self.frames[1], b"B" * 200)
        p2 = self.backup()

        abandoned = self.dest / f"pending-{'f' * 32}"
        abandoned.mkdir(mode=0o700)
        _, err_pend = self.call("prune", "--dest", str(self.dest), "--point", p1, success=False)
        self.assertEqual(err_pend["code"], "INCOMPLETE_PUBLICATION")
        abandoned.rmdir()

        plan_dir, _ = self.call("prune", "--dest", str(self.dest), "--point", p1)
        extra_file = self.dest / f"point-{p2}" / "frames" / "2025/01/02/stray-extra.jpg"

        class _AddExtraFileCmd:
            def __init__(self, fpath):
                self._fpath = fpath
                self._step = 0

            def readline(self, _limit=-1):
                self._step += 1
                if self._step == 1:
                    self._fpath.write_bytes(b"stray")
                    os.chmod(self._fpath, 0o600)
                    return json.dumps({"command": "revalidate_survivors"}) + "\n"
                return json.dumps({"command": "abort"}) + "\n"

        with self.audit_coordinator() as (aid, adir, lfd, _):
            with self.assertRaises(prune.PruneError) as cm_extra:
                prune.prune_points(
                    str(self.dest), explicit_points=[p1], apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan=plan_dir["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                    mount_witness=self.witness, event_stream=io.StringIO(),
                    command_stream=_AddExtraFileCmd(extra_file),
                )
        self.assertEqual(cm_extra.exception.code, "SURVIVING_POINT_CORRUPT")
        extra_file.unlink()

        with cli.admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                             min_free_inodes=0, require_private_root=True) as guard:
            inspected = guard.inspect_points()
            p2_rec = next(p for p in inspected["verified"] if p["run_id"] == p2)
            rpath = self.dest / p2_rec["receipt_name"]
            orig_rbytes = rpath.read_bytes()
            rpath.write_bytes(b"{corrupt")
            os.chmod(rpath, 0o600)
            with self.assertRaises(prune.PruneError) as cm_rc:
                prune._scrub_surviving_points(guard, [p2_rec])
            self.assertEqual(cm_rc.exception.code, "SURVIVING_POINT_CORRUPT")
            bad_obj = json.loads(orig_rbytes)
            bad_obj["bytes"] = bad_obj["bytes"] + 999
            rpath.write_bytes(framing.canonical_json(bad_obj))
            os.chmod(rpath, 0o600)
            with self.assertRaises(prune.PruneError) as cm_mm:
                prune._scrub_surviving_points(guard, [{**p2_rec, "bytes": bad_obj["bytes"]}])
            self.assertEqual(cm_mm.exception.code, "SURVIVING_POINT_CORRUPT")
            rpath.write_bytes(orig_rbytes)
            os.chmod(rpath, 0o600)

    def test_quarantine_renameat2_preserves_racing_replacement_and_atomic_rollback(self):
        qtest = self.root / "qtest"
        qtest.mkdir(mode=0o700)
        qsub = qtest / f"{prune.QUARANTINE_DIR_PREFIX}{'a' * 32}.d"
        qsub.mkdir(mode=0o700)
        qleaf = "target.jpg"
        (qtest / qleaf).write_bytes(b"original-data")
        os.chmod(qtest / qleaf, 0o600)
        qdir_fd = os.open(str(qtest), os.O_RDONLY | os.O_DIRECTORY)
        qsub_fd = os.open(str(qsub), os.O_RDONLY | os.O_DIRECTORY)
        try:
            qst = os.fstat(qdir_fd)
            qsub_ino = os.fstat(qsub_fd).st_ino
            qmnt = cli.admission.fd_mount_id(qdir_fd)
            orig_rn2 = prune.renameat2_noreplace

            def swap_before_rename(sfd, sname, dfd, dname):
                (qtest / qleaf).unlink()
                (qtest / qleaf).write_bytes(b"RACING_REPLACEMENT_MUST_SURVIVE")
                os.chmod(qtest / qleaf, 0o600)
                return orig_rn2(sfd, sname, dfd, dname)

            prog = {"reclaimed_bytes": 0, "preserved_shared_links": 0, "files_unlinked": 0}
            with patch.object(prune, "renameat2_noreplace", side_effect=swap_before_rename):
                with self.assertRaises(prune.PruneError) as cm_q:
                    prune._unlink_file_pinned(qdir_fd, qleaf, qst.st_dev, qmnt, progress=prog,
                                              quarantine_dir_fd=qsub_fd, quarantine_dir_ino=qsub_ino)
            self.assertEqual(cm_q.exception.code, "UNSAFE_ENTRY")
            self.assertEqual(prog["files_unlinked"], 0)
            q_items = list(qsub.iterdir())
            self.assertEqual(len(q_items), 1)
            self.assertEqual(q_items[0].read_bytes(), b"RACING_REPLACEMENT_MUST_SURVIVE")
            q_items[0].unlink()

            (qtest / qleaf).write_bytes(b"verified-target")
            os.chmod(qtest / qleaf, 0o600)

            def fail_unlink_after_recreate(*args, **kwargs):
                (qtest / qleaf).write_bytes(b"CONCURRENT_RECREATED_FILE")
                os.chmod(qtest / qleaf, 0o600)
                raise OSError(5, "EIO")

            with patch.object(prune.os, "unlink", side_effect=fail_unlink_after_recreate):
                with self.assertRaises(prune.PruneError) as cm_rb:
                    prune._unlink_file_pinned(qdir_fd, qleaf, qst.st_dev, qmnt, progress=prog,
                                              quarantine_dir_fd=qsub_fd, quarantine_dir_ino=qsub_ino)
            self.assertEqual(cm_rb.exception.code, "PRUNE_IO_FAILED")
            self.assertEqual((qtest / qleaf).read_bytes(), b"CONCURRENT_RECREATED_FILE")
            q_items_rb = list(qsub.iterdir())
            self.assertEqual(len(q_items_rb), 1)
            self.assertEqual(q_items_rb[0].read_bytes(), b"verified-target")
        finally:
            os.close(qsub_fd)
            os.close(qdir_fd)

    def test_retiring_recovery_requires_coordinator_rechecks_pins_and_recovers_quarantine_states(self):
        self.write_frame(self.frames[0], b"A" * 100)
        p1 = self.backup()
        self.write_frame(self.frames[1], b"B" * 200)
        p2 = self.backup()

        # Un-audited --recover-retiring --apply fails closed with ORCHESTRATOR_REQUIRED
        _, err_no_coord = self.call_recover("--camera-scratch-dir", str(self.scratch),
                                            success=False, include_coordinator=False)
        self.assertEqual(err_no_coord["code"], "ORCHESTRATOR_REQUIRED")

        # Audit-dir aliased to destination root is rejected by AuditCoordinatorBinding (dest_key[:2] match)!
        alias_aid = str(uuid.uuid4())
        alias_lock = self.dest / f".retention-apply-{alias_aid}.lock"
        alias_fd = os.open(str(alias_lock), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            fcntl.flock(alias_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _, err_alias = self.call(
                "prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                "--apply-id", alias_aid, "--audit-dir", str(self.dest), "--audit-run-lock-fd", str(alias_fd),
                "--mount-witness-file", str(self.witness_file), "--camera-scratch-dir", str(self.scratch),
                success=False,
            )
            self.assertEqual(err_alias["code"], "ORCHESTRATOR_REQUIRED")
        finally:
            os.close(alias_fd)
            alias_lock.unlink()

        # Empty prepared .c15-q-<32hex>.d (crash before journal publish) is NOT corrupt in status and recovers cleanly!
        prep_q = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'d' * 32}.d"
        prep_q.mkdir(mode=0o700)
        st_prep, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(st_prep["corrupt_points"], [])
        rec_prep, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_prep["ok"])
        self.assertFalse(prep_q.exists())

        # Non-empty unjournaled .c15-q-<32hex>.d STILL reports corrupt in status and fails recovery!
        bad_q = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'e' * 32}.d"
        bad_q.mkdir(mode=0o700)
        (bad_q / "stray").write_bytes(b"x")
        st_bad, _ = self.call("status", "--dest", str(self.dest))
        self.assertTrue(any(c["run_id"] == "__prune_quarantine__" for c in st_bad["corrupt_points"]))
        _, err_bad = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_bad["code"], "INTEGRITY")
        (bad_q / "stray").unlink()
        bad_q.rmdir()

        # Journaled cleanup_tmp recovers stale .c15-prune-journal.json.tmp even if interrupted mid-quarantine!
        stale_tmp = self.dest / prune.PRUNE_JOURNAL_TMP
        stale_tmp.write_bytes(b"partial-journal")
        os.chmod(stale_tmp, 0o600)
        rec_tmp, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_tmp["ok"])
        self.assertFalse(stale_tmp.exists())

        # Retiring point: pending-* refusal, mid-subset pin refusal, unjournaled q-entry refusal, and clean recovery
        id1, q_dir_path = self._stage_retiring_point(p1, with_qdir=True)
        abandoned = self.dest / f"pending-{'f' * 32}"
        abandoned.mkdir(mode=0o700)
        _, err_rec_pend = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_rec_pend["code"], "INCOMPLETE_PUBLICATION")
        abandoned.rmdir()

        orig_subset = prune_scratch._verify_retiring_tree_subset

        def pin_during_subset(*args, **kwargs):
            res = orig_subset(*args, **kwargs)
            pf = self.dest / ".retention-pins.json"
            pf.write_text(json.dumps({"version": 1, "pinned_point_ids": [p1]}))
            os.chmod(pf, 0o600)
            return res

        with patch.object(prune_scratch, "_verify_retiring_tree_subset", side_effect=pin_during_subset):
            _, err_rec_pin = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_rec_pin["code"], "PROTECTED_POINT_REFUSED")
        (self.dest / ".retention-pins.json").unlink()

        frame_rel = next(r for r, v in id1.items() if r.startswith("frames/") and not v["is_dir"])
        frame_path = self.dest / f"retiring-point-{p1}" / frame_rel
        q_dest = q_dir_path / ("c" * 32)
        # Impossible phase: quarantined point file while live receipt-<id>.json is still unretired MUST fail closed!
        frame_path.rename(q_dest)
        st_imp, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual([c["run_id"] for c in st_imp["corrupt_points"]], [p1])
        _, err_imp = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_imp["code"], "INTEGRITY")
        # Once receipt is retired to retiring-receipt-<id>.json, quarantined point file is a legal mid-unlink state!
        (self.dest / f"receipt-{p1}.json").rename(self.dest / f"retiring-receipt-{p1}.json")
        st_qfile, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(st_qfile["corrupt_points"], [])
        self.assertEqual(st_qfile["retiring_points"], [p1])

        q_dest.rename(frame_path)
        q_dest.write_bytes(b"UNJOURNALED_INODE")
        os.chmod(q_dest, 0o600)
        _, err_unj = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_unj["code"], "UNSAFE_ENTRY")
        self.assertEqual(q_dest.read_bytes(), b"UNJOURNALED_INODE")
        q_dest.unlink()

        frame_path.rename(q_dest)
        rec_q, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_q["ok"])
        self.assertFalse(q_dir_path.exists())
        self.assertFalse((self.dest / f"retiring-point-{p1}").exists())
        self.assertFalse((self.dest / prune.PRUNE_JOURNAL_FILENAME).exists())
        self.assertTrue((self.dest / f"point-{p2}").exists())

    def test_btrfs_directory_nlink_one_is_accepted_for_quarantine_directories(self):
        qtest = self.root / "btrfs-qtest"
        qtest.mkdir(mode=0o700)
        qsub = qtest / f"{prune.QUARANTINE_DIR_PREFIX}{'9' * 32}.d"
        qsub.mkdir(mode=0o700)
        qfd = os.open(str(qsub), os.O_RDONLY | os.O_DIRECTORY)
        try:
            real_st = os.fstat(qfd)
            fake_btrfs_st = os.stat_result((
                real_st.st_mode, real_st.st_ino, real_st.st_dev, 1,
                real_st.st_uid, real_st.st_gid, real_st.st_size,
                real_st.st_atime, real_st.st_mtime, real_st.st_ctime,
            ))
            (qsub / "entry").write_bytes(b"ok")
            with patch.object(prune_scratch.os, "fstat", return_value=fake_btrfs_st):
                prune_scratch.verify_quarantine_dir_state(
                    qfd, real_st.st_ino, real_st.st_dev, cli.admission.fd_mount_id(qfd), "entry")
        finally:
            os.close(qfd)

    def test_external_hardlinks_excluded_from_reclaimable_bytes_and_dash_pins_accepted(self):
        self.write_frame(self.frames[0], b"E" * 4096)
        p1 = self.backup()
        (self.source / self.frames[0]).unlink()
        self.write_frame(self.frames[1], b"F" * 1024)
        self.backup("--allow-removals")

        # Create an external hardlink outside all points pointing to p1's unique 4096-byte frame!
        ext_link = self.root / "external-hardlink.jpg"
        p1_frame = self.dest / f"point-{p1}" / "frames" / self.frames[0]
        os.link(p1_frame, ext_link)
        self.assertEqual(os.stat(p1_frame).st_nlink, 2)

        dry, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1", "--pin=-dash-pin", "--active-anchor=-dash-anc")
        self.assertTrue(dry["ok"])
        cand = next(c for c in dry["candidates"] if c["run_id"] == p1)
        # p1's 4096-byte frame has st_nlink == 2 (external link), so it MUST NOT count as reclaimable bytes!
        self.assertLess(dry["reclaimable_bytes_estimate"], 4096)
        self.assertLess(cand["exclusive_bytes"], 4096)
        ext_link.unlink()
        dry_unlinked, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        self.assertGreaterEqual(dry_unlinked["reclaimable_bytes_estimate"], 4096)

        # Corrupt live receipt alongside .c15-prune-journal.json (pre-rename crash) MUST report corrupt in status!
        pt1 = self.dest / f"point-{p1}"
        rc1 = self.dest / f"receipt-{p1}.json"
        pt1_st, rc1_st = pt1.stat(), rc1.stat()
        rc1_raw = rc1.read_bytes()
        rc1_obj = json.loads(rc1_raw)
        q_empty = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'7' * 32}.d"
        q_empty.mkdir(mode=0o700)
        jpath = self.dest / prune.PRUNE_JOURNAL_FILENAME
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": rc1_obj["manifest_sha256"],
            "point_ino": pt1_st.st_ino, "receipt_ino": rc1_st.st_ino, "phase": "retiring",
            "quarantine_dir": q_empty.name, "quarantine_dir_ino": os.stat(q_empty).st_ino,
            "allowed_paths": ["expected.json", "frames"],
            "entry_identities": {
                "expected.json": {"ino": (pt1 / "expected.json").stat().st_ino, "is_dir": False},
                "frames": {"ino": (pt1 / "frames").stat().st_ino, "is_dir": True},
            },
        }))
        os.chmod(jpath, 0o600)
        rc1.write_bytes(b"{corrupt")
        os.chmod(rc1, 0o600)
        st_corrupt, _ = self.call("status", "--dest", str(self.dest))
        self.assertTrue(any(c["run_id"] == p1 for c in st_corrupt["corrupt_points"]))
        rc1.write_bytes(rc1_raw)
        os.chmod(rc1, 0o600)
        jpath.unlink()
        q_empty.rmdir()

        # Stale .c15-prune-journal.json.tmp + .c15-prune-journal.json.stage left by interrupted recovery MUST recover cleanly!
        tmp_j = self.dest / prune.PRUNE_JOURNAL_TMP
        stage_j = self.dest / prune.PRUNE_JOURNAL_STAGE
        q_stale = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'9' * 32}.d"
        q_stale.mkdir(mode=0o700)
        tmp_j.write_bytes(b'{"partial":true}')
        os.chmod(tmp_j, 0o600)
        stage_j.write_bytes(b'{"stale_stage":true}')
        os.chmod(stage_j, 0o600)
        rec_out, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_out["ok"])
        self.assertFalse(tmp_j.exists())
        self.assertFalse(stage_j.exists())
        self.assertFalse(q_stale.exists())

    def test_audit_reserve_orphan_quarantine_and_live_schedule_fence_swap(self):
        self.write_frame(self.frames[0], b"a" * 512)
        p1 = self.backup()
        self.write_frame(self.frames[1], b"b" * 512)
        p2 = self.backup()

        # Setup retiring point p1 with journal lacking quarantine_dir + an orphan empty quarantine dir + stale .stage
        # (simulates crash right after open_quarantine_dir before .stage journal publication!)
        pt1 = self.dest / f"point-{p1}"
        rc1 = self.dest / f"receipt-{p1}.json"
        pt1_st, rc1_st = pt1.stat(), rc1.stat()
        rc1_obj = json.loads(rc1.read_bytes())
        allowed, identities = [], {}
        for root_dir, dirs, files in os.walk(pt1):
            for name in sorted(dirs) + sorted(files):
                full = Path(root_dir) / name
                rel = full.relative_to(pt1).as_posix()
                st = full.stat()
                allowed.append(rel)
                identities[rel] = {"ino": st.st_ino, "is_dir": full.is_dir()}
        os.rename(pt1, self.dest / f"retiring-point-{p1}")
        jpath = self.dest / prune.PRUNE_JOURNAL_FILENAME
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": rc1_obj["manifest_sha256"],
            "point_ino": pt1_st.st_ino, "receipt_ino": rc1_st.st_ino, "phase": "retiring",
            "allowed_paths": sorted(allowed), "entry_identities": identities,
        }))
        os.chmod(jpath, 0o600)
        q_orphan = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'a' * 32}.d"
        q_orphan.mkdir(mode=0o700)
        stage_j = self.dest / prune.PRUNE_JOURNAL_STAGE
        stage_j.write_bytes(b'{"interrupted":true}')
        os.chmod(stage_j, 0o600)

        # 1. Missing audit reservation file MUST fail closed before any mutation!
        with self.audit_coordinator() as (aid, adir, lfd, write_cp):
            write_cp(p1, rc1_obj["manifest_sha256"])
            (self.audit_dir / f".retention-audit-{aid}.reserve").unlink()
            _, err = self.call(
                "prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                "--mount-witness-file", str(self.witness_file),
                "--camera-scratch-dir", str(self.scratch),
                "--apply-id", aid, "--audit-dir", adir, "--audit-run-lock-fd", str(lfd),
                "--schedule-state-dir", str(self.sched_dir), "--schedule-fence-fd", str(self.sched_fd),
                success=False,
            )
            self.assertEqual(err["code"], "ORCHESTRATOR_REQUIRED")
            self.assertTrue((self.dest / f"retiring-point-{p1}").exists())

        # 2. Replacing schedule_state_dir DURING survivor scrub inside destructive recovery fails closed BEFORE mutating!
        sched_dir = self.root / "sched-live-swap"
        sched_moved = self.root / "sched-live-swap-moved"
        sched_dir.mkdir(mode=0o700)
        sfd = os.open(str(sched_dir), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(sfd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        try:
            with self.audit_coordinator() as (aid2, adir2, lfd2, write_cp2):
                write_cp2(p1, rc1_obj["manifest_sha256"])
                orig_scrub = prune._scrub_surviving_points

                def swap_during_scrub(guard, protected_points):
                    res = orig_scrub(guard, protected_points)
                    os.rename(sched_dir, sched_moved)
                    sched_dir.mkdir(mode=0o700)
                    return res

                with patch.object(prune, "_scrub_surviving_points", side_effect=swap_during_scrub):
                    _, err2 = self.call(
                        "prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                        "--mount-witness-file", str(self.witness_file),
                        "--camera-scratch-dir", str(self.scratch),
                        "--apply-id", aid2, "--audit-dir", adir2, "--audit-run-lock-fd", str(lfd2),
                        "--schedule-state-dir", str(sched_dir), "--schedule-fence-fd", str(sfd),
                        success=False,
                    )
                self.assertEqual(err2["code"], "ACTIVE_RESTORE_LOCK")
                self.assertTrue((self.dest / f"retiring-point-{p1}").exists())
                self.assertTrue(rc1.exists())
        finally:
            os.close(sfd)

        # 3. With intact schedule fence + reserve, recovery adopts orphan empty quarantine dir & cleans stale .stage!
        sched_ok = self.root / "sched-ok"
        sched_ok.mkdir(mode=0o700)
        sfd_ok = os.open(str(sched_ok), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(sfd_ok, fcntl.LOCK_SH | fcntl.LOCK_NB)
        try:
            with self.audit_coordinator() as (aid3, adir3, lfd3, write_cp3):
                write_cp3(p1, rc1_obj["manifest_sha256"])
                ok_out, _ = self.call(
                    "prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                    "--mount-witness-file", str(self.witness_file),
                    "--camera-scratch-dir", str(self.scratch),
                    "--apply-id", aid3, "--audit-dir", adir3, "--audit-run-lock-fd", str(lfd3),
                    "--schedule-state-dir", str(sched_ok), "--schedule-fence-fd", str(sfd_ok),
                )
            self.assertTrue(ok_out["ok"])
            self.assertFalse((self.dest / f"retiring-point-{p1}").exists())
            self.assertFalse(q_orphan.exists())
            self.assertFalse(stage_j.exists())
            self.assertTrue((self.dest / f"point-{p2}").exists())
        finally:
            os.close(sfd_ok)

        # 4. Normal --apply camera prune inherits schedule_state_dir + schedule_fence_fd, fsyncs q_parent after unlink,
        #    and fails closed if schedule_state_dir is swapped before point retirement!
        self.write_frame(self.frames[2], b"c" * 512)
        p3 = self.backup()
        dry_norm, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        sched_norm = self.root / "sched-norm"
        sched_norm.mkdir(mode=0o700)
        sfd_norm = os.open(str(sched_norm), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(sfd_norm, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fsync_fds = []
        orig_fsync = prune.os.fsync
        try:
            def spy_fsync(fd):
                fsync_fds.append(fd)
                return orig_fsync(fd)

            with self.audit_coordinator() as (aid_n, adir_n, lfd_n, write_cp_n):
                cand_p2 = next(c for c in dry_norm["candidates"] if c["run_id"] == p2)
                write_cp_n(p2, cand_p2["manifest_sha256"])
                cmds = io.StringIO(json.dumps({
                    "command": "retire", "apply_id": aid_n, "plan_sha256": dry_norm["plan_sha256"],
                    "run_id": p2, "manifest_sha256": cand_p2["manifest_sha256"],
                }) + "\n" + json.dumps({"command": "finish"}) + "\n")
                evs = io.StringIO()
                with patch.object(prune.os, "fsync", side_effect=spy_fsync):
                    prune.prune_points(
                        str(self.dest), explicit_points=[p2],
                        camera_scratch_dirs=[str(self.scratch)],
                        apply_changes=True, authorize_each_point=True,
                        confirm_plan=dry_norm["plan_sha256"],
                        apply_id=aid_n, audit_dir=adir_n, audit_run_lock_fd=lfd_n,
                        schedule_state_dir=str(sched_norm), schedule_fence_fd=sfd_norm,
                        mount_witness=self.witness, event_stream=evs, command_stream=cmds,
                    )
                self.assertFalse((self.dest / f"point-{p2}").exists())
                self.assertTrue((self.dest / f"point-{p3}").exists())
                # Quarantine parent fd was synced after unlink (multiple fsync calls recorded)
                self.assertGreaterEqual(len(fsync_fds), 3)
        finally:
            os.close(sfd_norm)

    def test_slice3_fdinfo_flock_schedule_schema_cleanup_tmp_and_live_point_recovery(self):
        self.write_frame(self.frames[0], b"S1" * 200)
        p1 = self.backup()
        self.write_frame(self.frames[1], b"S2" * 200)
        p2 = self.backup()
        dry, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        p1_sha = dry["candidates"][0]["manifest_sha256"]

        # 1. Unlocked inherited FD fails closed via /proc/self/fdinfo even when ANOTHER FD holds flock on same dir!
        unlocked_sfd = os.open(str(self.sched_dir), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            with self.audit_coordinator() as (aid, adir, lfd, write_cp):
                write_cp(p1, p1_sha)
                with self.assertRaises(prune.PruneError) as cm_u:
                    prune.prune_points(
                        str(self.dest), explicit_points=[p1], apply_changes=True, authorize_each_point=True,
                        confirm_plan=dry["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                        schedule_state_dir=str(self.sched_dir), schedule_fence_fd=unlocked_sfd,
                        mount_witness=self.witness, event_stream=io.StringIO(), command_stream=io.StringIO(),
                    )
                self.assertEqual(cm_u.exception.code, "ACTIVE_RESTORE_LOCK")
        finally:
            os.close(unlocked_sfd)

        # 2. Malformed schedule journal schema AND journal disappearance after initial read BOTH fail closed!
        sched_jdir = self.root / "sched-schema"
        sched_jdir.mkdir(mode=0o700)
        sst = os.stat(sched_jdir)
        valid_journal = {
            "version": 1,
            "rootIdentity": {"dev": sst.st_dev, "ino": sst.st_ino, "uid": sst.st_uid, "mode": 0o700},
            "latestVerifiedCycle": None, "activeCycle": None, "retryState": None,
            "reconciliationLatched": None, "restoreFenced": False, "runs": [],
        }
        jfile = sched_jdir / ".backup-schedule-journal.json"
        jfile.write_bytes(framing.canonical_json({**valid_journal, "extraKey": 1}))
        os.chmod(jfile, 0o600)
        sfd_j = os.open(str(sched_jdir), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(sfd_j, fcntl.LOCK_SH | fcntl.LOCK_NB)
        try:
            with self.audit_coordinator() as (aid, adir, lfd, write_cp):
                write_cp(p1, p1_sha)
                with self.assertRaises(prune.PruneError) as cm_badj:
                    prune.prune_points(
                        str(self.dest), explicit_points=[p1], apply_changes=True, authorize_each_point=True,
                        confirm_plan=dry["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                        schedule_state_dir=str(sched_jdir), schedule_fence_fd=sfd_j,
                        mount_witness=self.witness, event_stream=io.StringIO(), command_stream=io.StringIO(),
                    )
                self.assertEqual(cm_badj.exception.code, "ACTIVE_RESTORE_LOCK")
                # Valid journal loads cleanly, then .backup-schedule.restore-fenced marker OR disappearance fails closed!
                jfile.write_bytes(framing.canonical_json(valid_journal))
                os.chmod(jfile, 0o600)
                with prune_scratch.AuditCoordinatorBinding(
                        adir, aid, lfd, (0, 0),
                        schedule_state_dir=str(sched_jdir), schedule_fence_fd=sfd_j) as coord:
                    fence_marker = sched_jdir / ".backup-schedule.restore-fenced"
                    fence_marker.write_bytes(b'{"version":1}\n')
                    os.chmod(fence_marker, 0o600)
                    with self.assertRaises(prune.PruneError) as cm_fenced:
                        coord.assert_schedule_fence_safe(p1)
                    self.assertEqual(cm_fenced.exception.code, "ACTIVE_RESTORE_LOCK")
                    fence_marker.unlink()
                    jfile.unlink()
                    with self.assertRaises(prune.PruneError) as cm_gone:
                        coord.assert_schedule_fence_safe(p1)
                    self.assertEqual(cm_gone.exception.code, "ACTIVE_RESTORE_LOCK")
        finally:
            os.close(sfd_j)

        # 3. Recovery pending_point NOT listed in planned_candidates fails closed!
        with self.audit_coordinator() as (aid, adir, lfd, _):
            ast = os.stat(self.audit_dir)
            (self.audit_dir / "retention-audit.json").write_bytes(framing.canonical_json({
                "version": 1,
                "root_identity": {"dev": str(ast.st_dev), "ino": str(ast.st_ino), "uid": int(ast.st_uid), "mode": 0o700},
                "records": [{
                    "apply_id": aid, "status": "in_progress",
                    "scopes": [{
                        "category": "raw_camera_media",
                        "pending_point": {"point_id": p1, "manifest_sha256": p1_sha},
                        "planned_candidates": [],
                    }],
                }],
            }))
            os.chmod(self.audit_dir / "retention-audit.json", 0o600)
            with prune_scratch.AuditCoordinatorBinding(
                    adir, aid, lfd, (0, 0),
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd) as coord:
                with self.assertRaises(prune.PruneError) as cm_plan:
                    coord.verify_recovery_authorized(p1, p1_sha)
                self.assertEqual(cm_plan.exception.code, "ORCHESTRATOR_REQUIRED")

        # 4. Pre-rename live-point recovery rejects corrupt expected.json AND transitions to cleanup_tmp before .tmp quarantine!
        pt1 = self.dest / f"point-{p1}"
        rc1 = self.dest / f"receipt-{p1}.json"
        pt1_st, rc1_st = pt1.stat(), rc1.stat()
        rc1_obj = json.loads(rc1.read_text())
        q_pre = self.dest / f"{prune.QUARANTINE_DIR_PREFIX}{'6' * 32}.d"
        q_pre.mkdir(mode=0o700)
        jpath = self.dest / prune.PRUNE_JOURNAL_FILENAME
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": rc1_obj["manifest_sha256"],
            "point_ino": pt1_st.st_ino, "receipt_ino": rc1_st.st_ino, "phase": "retiring",
            "quarantine_dir": q_pre.name, "quarantine_dir_ino": q_pre.stat().st_ino,
            "allowed_paths": ["expected.json", "frames"],
            "entry_identities": {
                "expected.json": {"ino": (pt1 / "expected.json").stat().st_ino, "is_dir": False},
                "frames": {"ino": (pt1 / "frames").stat().st_ino, "is_dir": True},
            },
        }))
        os.chmod(jpath, 0o600)
        exp_path = pt1 / "expected.json"
        orig_exp = exp_path.read_bytes()
        exp_path.write_bytes(b"{corrupt")
        os.chmod(exp_path, 0o600)
        _, err_live = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_live["code"], "INTEGRITY")
        exp_path.write_bytes(orig_exp)
        os.chmod(exp_path, 0o600)
        # With valid live point + stale .tmp, recovery transitions journal to cleanup_tmp BEFORE quarantining .tmp!
        tmp_path = self.dest / prune.PRUNE_JOURNAL_TMP
        tmp_path.write_bytes(b'{"partial":1}')
        os.chmod(tmp_path, 0o600)
        phases_before_unlink = []
        orig_unlink_pinned = prune._unlink_file_pinned

        def spy_unlink(*a, **kw):
            jcur = json.loads(jpath.read_bytes()) if jpath.exists() else None
            phases_before_unlink.append(jcur.get("phase") if isinstance(jcur, dict) else None)
            return orig_unlink_pinned(*a, **kw)

        with patch.object(prune, "_unlink_file_pinned", side_effect=spy_unlink):
            rec_ok, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_ok["ok"])
        self.assertEqual(phases_before_unlink, ["cleanup_tmp"])
        self.assertFalse(tmp_path.exists())
        self.assertFalse(jpath.exists())
        self.assertFalse(q_pre.exists())


if __name__ == "__main__":
    unittest.main()
