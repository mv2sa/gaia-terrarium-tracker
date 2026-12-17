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
        self.source = self.root / "source"
        self.dest = self.root / "dest"
        self.scratch = self.root / "scratch"
        self.audit_dir = self.root / "audit"
        for d in (self.source, self.dest, self.scratch, self.audit_dir):
            d.mkdir(mode=0o700)
        with cli.admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                             min_free_inodes=0) as guard:
            info = cli.admission.find_mount_for_fd(guard._dest_fd)
        self.witness = {key: info[key] for key in cli.admission._WITNESS_KEYS}
        self.witness_file = self.root / "dest-witness.json"
        self.witness_file.write_bytes(framing.canonical_json(self.witness))
        self.witness_file.chmod(0o600)
        self.frames = [f"2025/01/0{i + 1}/cam_2025010{i + 1}000000.jpg" for i in range(4)]

    def tearDown(self):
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
        lfd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        fcntl.flock(lfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield aid, str(self.audit_dir), lfd, identity
        finally:
            os.close(lfd)
            with contextlib.suppress(OSError):
                lock_path.unlink()

    def call_recover(self, *args, success=True):
        return self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                         "--mount-witness-file", str(self.witness_file), *args, success=success)

    def test_exact_iso_math_lock_hierarchy_pending_dirs_dir_membership_and_recovery_pin_recheck(self):
        self.write_frame(self.frames[0], b"A" * 100)
        self.write_frame(self.frames[1], b"B" * 200)
        p1 = self.backup()
        self.write_frame(self.frames[2], b"C" * 300)
        p3 = self.backup()

        # 1. Exact integer millisecond ISO parsing (no float off-by-1ms on 2004-09-18T13:12:28.120Z)
        self.assertEqual(prune.parse_canonical_iso_ms("2004-09-18T13:12:28.120Z"), 1095513148120)

        # 2. Exclusive dest_root lock (prune) fences status & verify with DESTINATION_BUSY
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

        # 3. Ordinary backup (lock=True -> .c13-backup.lock only) runs concurrently with LOCK_SH readers,
        #    while prune --apply (lock="exclusive") still contends with LOCK_SH readers!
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
            p4 = self.backup()
            self.assertTrue((self.dest / f"point-{p4}").exists())
            plan_sh, _ = self.call("prune", "--dest", str(self.dest), "--point", p1)
            with self.audit_coordinator() as (aid, adir, lfd, _):
                with self.assertRaises(cli.admission.AdmissionError) as cm_busy:
                    prune.prune_points(
                        str(self.dest), explicit_points=[p1], apply_changes=True, authorize_each_point=True,
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                        confirm_plan=plan_sh["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                        mount_witness=self.witness, event_stream=io.StringIO(), command_stream=io.StringIO(),
                    )
            self.assertEqual(cm_busy.exception.code, "DESTINATION_BUSY")
        finally:
            dest_sh.stdin.close()
            dest_sh.wait(timeout=5)
            dest_sh.stdout.close()
            dest_sh.stderr.close()

        # 4. Abandoned pending-* top-level directory fails closed with INCOMPLETE_PUBLICATION in prune!
        abandoned = self.dest / f"pending-{'f' * 32}"
        abandoned.mkdir(mode=0o700)
        _, err_pend = self.call("prune", "--dest", str(self.dest), "--point", p1, success=False)
        self.assertEqual(err_pend["code"], "INCOMPLETE_PUBLICATION")
        abandoned.rmdir()

        # 5. Extra unmanifested file added inside survivor frames/YYYY/MM/DD after scrub is caught by revalidate_camera_survivors!
        plan_dir, _ = self.call("prune", "--dest", str(self.dest), "--point", p1)
        extra_file = self.dest / f"point-{p4}" / "frames" / "2025/01/01/stray-extra.jpg"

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
                    confirm_plan=plan_dir["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                    mount_witness=self.witness, event_stream=io.StringIO(),
                    command_stream=_AddExtraFileCmd(extra_file),
                )
        self.assertEqual(cm_extra.exception.code, "SURVIVING_POINT_CORRUPT")
        extra_file.unlink()

        # 6. Recovery rejects abandoned pending-* AND catches pins added DURING _verify_retiring_tree_subset()!
        pt1 = self.dest / f"point-{p1}"
        rc1 = self.dest / f"receipt-{p1}.json"
        pt1_st, rc1_st = pt1.stat(), rc1.stat()
        rc1_obj = json.loads(rc1.read_text())
        all1, id1 = [], {}
        for wr, ds, fs_list in os.walk(pt1):
            rb = os.path.relpath(wr, pt1)
            for nm in ds:
                rl = nm if rb == "." else f"{rb}/{nm}"
                all1.append(rl)
                id1[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": True}
            for nm in fs_list:
                rl = nm if rb == "." else f"{rb}/{nm}"
                all1.append(rl)
                id1[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": False}
        pt1.rename(self.dest / f"retiring-point-{p1}")
        (self.dest / prune.PRUNE_JOURNAL_FILENAME).write_text(json.dumps({
            "version": 1, "run_id": p1, "manifest_sha256": rc1_obj["manifest_sha256"],
            "point_ino": pt1_st.st_ino, "receipt_ino": rc1_st.st_ino, "phase": "retiring",
            "allowed_paths": sorted(all1), "entry_identities": id1,
        }))
        os.chmod(self.dest / prune.PRUNE_JOURNAL_FILENAME, 0o600)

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
        self.assertTrue((self.dest / f"retiring-point-{p1}").exists())
        self.assertTrue((self.dest / f"point-{p3}").exists())

        # 7. Pass 8, 9 & 10 regressions:
        #    (a) Quarantine-and-verify into a descriptor-pinned 0700 LOCK_EX quarantine directory
        #        via renameat2_noreplace preserves a racing replacement WITHOUT unlinking,
        #        AND atomic no-replace rollback NEVER overwrites a concurrently recreated pathname!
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

            # Atomic no-replace rollback: when os.unlink fails AFTER another writer recreates qleaf,
            # renameat2_noreplace fails EEXIST and preserves BOTH the recreated qleaf AND quarantined file!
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

        #    (b) Interrupted quarantine transitions (.c15-q-<32hex>.d holding a journaled frame)
        #        report clean retiring in status and recover cleanly via --recover-retiring --apply,
        #        while an unjournaled replacement inside .c15-q-<32hex>.d is refused (UNSAFE_ENTRY)!
        (self.dest / ".retention-pins.json").unlink()
        frame_rel = next(r for r, v in id1.items() if r.startswith("frames/") and not v["is_dir"])
        frame_path = self.dest / f"retiring-point-{p1}" / frame_rel
        q_dir_name = f"{prune.QUARANTINE_DIR_PREFIX}{'b' * 32}.d"
        q_dir_path = self.dest / q_dir_name
        q_dir_path.mkdir(mode=0o700)
        q_dir_ino = os.stat(q_dir_path).st_ino
        j_path = self.dest / prune.PRUNE_JOURNAL_FILENAME
        j_doc = json.loads(j_path.read_text())
        j_doc["quarantine_dir"] = q_dir_name
        j_doc["quarantine_dir_ino"] = q_dir_ino
        j_path.write_bytes(framing.canonical_json(j_doc))
        os.chmod(j_path, 0o600)
        q_dest = q_dir_path / ("c" * 32)
        frame_path.rename(q_dest)
        st_qfile, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(st_qfile["corrupt_points"], [])
        self.assertEqual(st_qfile["retiring_points"], [p1])
        # Unjournaled replacement inside quarantine dir -> refused with UNSAFE_ENTRY and NOT deleted!
        q_bytes = q_dest.read_bytes()
        q_dest.rename(frame_path)
        q_dest.write_bytes(b"UNJOURNALED_INODE")
        os.chmod(q_dest, 0o600)
        _, err_unj = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_unj["code"], "UNSAFE_ENTRY")
        self.assertEqual(q_dest.read_bytes(), b"UNJOURNALED_INODE")
        q_dest.unlink()
        # Crash after moving verified frame into quarantine dir -> recovers cleanly and removes quarantine dir!
        frame_path.rename(q_dest)
        self.assertGreater(len(q_bytes), 0)
        rec_q, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertTrue(rec_q["ok"])
        self.assertFalse(q_dir_path.exists())
        self.assertFalse((self.dest / f"retiring-point-{p1}").exists())
        self.assertFalse((self.dest / prune.PRUNE_JOURNAL_FILENAME).exists())

        #    (c) _scrub_surviving_points rejects receipt replaced after inspect_points() AND manifest/receipt field mismatch!
        with cli.admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                             min_free_inodes=0, require_private_root=True) as guard:
            inspected = guard.inspect_points()
            p4_rec = next(p for p in inspected["verified"] if p["run_id"] == p4)
            rpath = self.dest / p4_rec["receipt_name"]
            orig_rbytes = rpath.read_bytes()
            # Tamper receipt on disk AFTER inspect_points()!
            rpath.write_bytes(b"{corrupt")
            os.chmod(rpath, 0o600)
            with self.assertRaises(prune.PruneError) as cm_rc:
                prune._scrub_surviving_points(guard, [p4_rec])
            self.assertEqual(cm_rc.exception.code, "SURVIVING_POINT_CORRUPT")
            # Receipt with mismatched files/bytes vs expected.json!
            bad_obj = json.loads(orig_rbytes)
            bad_obj["bytes"] = bad_obj["bytes"] + 999
            rpath.write_bytes(framing.canonical_json(bad_obj))
            os.chmod(rpath, 0o600)
            bad_point = {**p4_rec, "bytes": bad_obj["bytes"]}
            with self.assertRaises(prune.PruneError) as cm_mm:
                prune._scrub_surviving_points(guard, [bad_point])
            self.assertEqual(cm_mm.exception.code, "SURVIVING_POINT_CORRUPT")
            rpath.write_bytes(orig_rbytes)
            os.chmod(rpath, 0o600)


if __name__ == "__main__":
    unittest.main()
