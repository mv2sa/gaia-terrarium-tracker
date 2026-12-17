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

        # 7. Pass 8 regressions:
        #    (a) Quarantine-and-verify in _unlink_file_pinned preserves a racing replacement WITHOUT unlinking!
        qtest = self.root / "qtest"
        qtest.mkdir(mode=0o700)
        qleaf = "target.jpg"
        (qtest / qleaf).write_bytes(b"original-data")
        os.chmod(qtest / qleaf, 0o600)
        qdir_fd = os.open(str(qtest), os.O_RDONLY | os.O_DIRECTORY)
        try:
            qst = os.fstat(qdir_fd)
            qmnt = cli.admission.fd_mount_id(qdir_fd)
            orig_rename = os.rename

            def swap_before_rename(src, dst, **kw):
                (qtest / qleaf).unlink()
                (qtest / qleaf).write_bytes(b"RACING_REPLACEMENT_MUST_SURVIVE")
                os.chmod(qtest / qleaf, 0o600)
                return orig_rename(src, dst, **kw)

            prog = {"reclaimed_bytes": 0, "preserved_shared_links": 0, "files_unlinked": 0}
            with patch.object(prune.os, "rename", side_effect=swap_before_rename):
                with self.assertRaises(prune.PruneError) as cm_q:
                    prune._unlink_file_pinned(qdir_fd, qleaf, qst.st_dev, qmnt, progress=prog)
            self.assertEqual(cm_q.exception.code, "UNSAFE_ENTRY")
            self.assertEqual(prog["files_unlinked"], 0)
            qdirs = [n for n in os.listdir(qtest) if n.startswith(".c15-q-")]
            self.assertEqual(len(qdirs), 1)
            self.assertEqual((qtest / qdirs[0] / qleaf).read_bytes(), b"RACING_REPLACEMENT_MUST_SURVIVE")
        finally:
            os.close(qdir_fd)

        #    (b) _scrub_surviving_points rejects receipt replaced after inspect_points() AND manifest/receipt field mismatch!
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
