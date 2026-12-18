import contextlib
import errno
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

from raw_camera_backup import cli, framing, prune


class PruneTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.dest = self.root / "dest"
        self.scratch = self.root / "scratch"
        self.audit_dir = self.root / "audit"
        self.sched_dir = self.root / "sched"
        self.source.mkdir(mode=0o700)
        self.dest.mkdir(mode=0o700)
        self.scratch.mkdir(mode=0o700)
        self.audit_dir.mkdir(mode=0o700)
        self.sched_dir.mkdir(mode=0o700)
        self.sched_fd = os.open(str(self.sched_dir), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fcntl.flock(self.sched_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        with cli.admission.DestinationGuard(str(self.dest), lock=False, min_free_bytes=0,
                                             min_free_inodes=0) as guard:
            info = cli.admission.find_mount_for_fd(guard._dest_fd)
        self.witness = {key: info[key] for key in cli.admission._WITNESS_KEYS}
        self.witness_file = self.root / "dest-witness.json"
        self.witness_file.write_bytes(framing.canonical_json(self.witness))
        self.witness_file.chmod(0o600)
        self.frames = [f"2025/01/0{i + 1}/cam_2025010{i + 1}000000.jpg" for i in range(4)]

    @contextlib.contextmanager
    def audit_coordinator(self, apply_id=None, *, lock=True):
        aid = apply_id or str(uuid.uuid4())
        ast = os.stat(self.audit_dir)
        identity = {
            "dev": str(ast.st_dev), "ino": str(ast.st_ino),
            "uid": int(ast.st_uid), "mode": stat.S_IMODE(ast.st_mode),
        }
        lock_path = self.audit_dir / f".retention-apply-{aid}.lock"
        reserve_path = self.audit_dir / f".retention-audit-{aid}.reserve"
        lfd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        if lock:
            fcntl.flock(lfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rfd = os.open(str(reserve_path), os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(rfd, os.urandom(4 * 1024 * 1024))
            os.fsync(rfd)
        finally:
            os.close(rfd)

        def write_checkpoint(run_id, manifest_sha256, *, include_pending=True):
            ledger = {
                "version": 1,
                "root_identity": identity,
                "records": [{
                    "apply_id": aid,
                    "status": "in_progress",
                    "scopes": [{
                        "category": "raw_camera_media",
                        "pending_point": (
                            {"point_id": run_id, "manifest_sha256": manifest_sha256}
                            if include_pending else None
                        ),
                        "planned_candidates": [
                            {"point_id": run_id, "manifest_sha256": manifest_sha256}
                        ],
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

    def call_orchestrated(self, *args, success=True, include_witness=True, include_coordinator=True):
        out, err = io.StringIO(), io.StringIO()
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            class _AutoStdin:
                def __init__(self, buf):
                    self._buf = buf
                    self._pos = 0
                    self._plan_sha = None

                def readline(self, _limit=-1):
                    chunk = self._buf.getvalue()[self._pos:]
                    self._pos = len(self._buf.getvalue())
                    for line in chunk.splitlines():
                        ev = json.loads(line)
                        if ev.get("event") == "preflight_ready":
                            self._plan_sha = ev["plan_sha256"]
                        if ev.get("event") == "ready_for_point":
                            write_checkpoint(ev["run_id"], ev["manifest_sha256"])
                            return json.dumps({
                                "command": "retire",
                                "apply_id": aid,
                                "plan_sha256": self._plan_sha,
                                "run_id": ev["run_id"],
                                "manifest_sha256": ev["manifest_sha256"],
                            }) + "\n"
                    return json.dumps({"command": "finish"}) + "\n"

            extra = []
            if include_witness:
                extra += ["--mount-witness-file", str(self.witness_file)]
            if include_coordinator:
                extra += ["--apply-id", aid, "--audit-dir", adir, "--audit-run-lock-fd", str(lfd),
                          "--schedule-state-dir", str(self.sched_dir), "--schedule-fence-fd", str(self.sched_fd)]
            with (patch.object(sys, "stdin", _AutoStdin(out)),
                  contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
                rc = cli.main([*args, *extra, "--authorize-each-point"])
        self.assertEqual(rc, 0 if success else 1, f"stdout={out.getvalue()} stderr={err.getvalue()}")
        final = None
        for line in out.getvalue().splitlines():
            ev = json.loads(line)
            if ev.get("event") == "final":
                final = ev["result"]
        return final, (json.loads(err.getvalue()) if err.getvalue() else None)

    def call_recover(self, *args, success=True, include_witness=True, include_coordinator=True):
        extra = ["--mount-witness-file", str(self.witness_file)] if include_witness else []
        if not include_coordinator:
            return self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             *extra, *args, success=success)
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
                             *extra, *args, success=success)

    def backup(self, *extra):
        out, _ = self.call("backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                           "--min-free-bytes", "0", "--min-free-inodes", "0", *extra)
        return out["receipt"]["run_id"]

    def set_inventory_ns(self, run_id, inventory_ns):
        rpath = self.dest / f"receipt-{run_id}.json"
        rec = json.loads(rpath.read_bytes())
        rec["inventory_ns"] = inventory_ns
        rpath.write_bytes(framing.canonical_json(rec))
        rpath.chmod(0o600)

    def create_three_hardlinked_points(self):
        self.write_frame(self.frames[0], b"A" * 100)
        self.write_frame(self.frames[1], b"B" * 200)
        self.write_frame(self.frames[2], b"C" * 300)
        p1 = self.backup()
        (self.source / self.frames[0]).unlink()
        p2 = self.backup("--allow-removals")
        (self.source / self.frames[1]).unlink()
        self.write_frame(self.frames[3], b"D" * 400)
        p3 = self.backup("--allow-removals")
        return p1, p2, p3

    def test_dry_run_default_policy_validation_clock_and_scratch_refusals(self):
        self.write_frame(self.frames[0], b"one")
        self.backup()
        _, err = self.call("prune", "--dest", str(self.dest), success=False)
        self.assertEqual(err["code"], "INVALID_POLICY")
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--apply=false", success=False)
        self.assertEqual(err["code"], "INVALID_ARGUMENT")
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-days", "5",
                           "--older-than", "2025-01-01T00:00:00.000Z", success=False)
        self.assertEqual(err["code"], "INVALID_POLICY")
        # Standalone direct prune --apply without --authorize-each-point fails closed (#4, #7)!
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--apply", "--confirm-plan", "a" * 64,
                           "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "ORCHESTRATOR_REQUIRED")
        # Destructive --apply and --recover-retiring --apply without --mount-witness-file fail closed!
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", "a" * 64,
                                        "--camera-scratch-dir", str(self.scratch),
                                        include_witness=False, success=False)
        self.assertEqual(err["code"], "MOUNT_WITNESS_REQUIRED")
        _, err = self.call_recover("--camera-scratch-dir", str(self.scratch),
                                   include_witness=False, success=False)
        self.assertEqual(err["code"], "MOUNT_WITNESS_REQUIRED")
        # Interactive TTY stdin refuses --authorize-each-point, and missing/unlocked coordinator binding fails closed!
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", "a" * 64,
                                        "--camera-scratch-dir", str(self.scratch),
                                        include_coordinator=False, success=False)
        self.assertEqual(err["code"], "ORCHESTRATOR_REQUIRED")

        class _TtyIn:
            def isatty(self):
                return True
        with self.audit_coordinator() as (aid, adir, lfd, _):
            with self.assertRaises(prune.PruneError) as tty_cm:
                prune.prune_points(
                    str(self.dest), keep_last=1, apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan="a" * 64, camera_scratch_dirs=[str(self.scratch)],
                    mount_witness=self.witness, command_stream=_TtyIn(), event_stream=io.StringIO(),
                )
            self.assertEqual(tty_cm.exception.code, "ORCHESTRATOR_REQUIRED")
        with self.audit_coordinator(lock=False) as (aid_u, adir_u, lfd_u, _):
            with self.assertRaises(prune.PruneError) as unl_cm:
                prune.prune_points(
                    str(self.dest), keep_last=1, apply_changes=True, authorize_each_point=True,
                    apply_id=aid_u, audit_dir=adir_u, audit_run_lock_fd=lfd_u,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan="a" * 64, camera_scratch_dirs=[str(self.scratch)],
                    mount_witness=self.witness, command_stream=io.StringIO(), event_stream=io.StringIO(),
                )
            self.assertEqual(unl_cm.exception.code, "ORCHESTRATOR_REQUIRED")
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", success=False)
        self.assertEqual(err["code"], "CONFIRMATION_REQUIRED")
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--confirm-plan", "a" * 64, success=False)
        self.assertEqual(err["code"], "INVALID_ARGUMENT")
        # Destructive --apply rejects --now clock spoofing!
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--now", "2026-01-01T00:00:00.000Z", "--apply",
                                        "--confirm-plan", "a" * 64, "--camera-scratch-dir", str(self.scratch),
                                        success=False)
        self.assertEqual(err["code"], "INVALID_ARGUMENT")
        # Destructive --apply without --camera-scratch-dir fails closed (no --allow-no-scratch bypass, #5)!
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", "a" * 64, success=False)
        self.assertEqual(err["code"], "SCRATCH_INSPECTION_REQUIRED")

    def test_hardlink_preservation_exact_reclaimed_bytes_verify_only_and_pins(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        p3_shared = self.dest / f"point-{p3}" / "frames" / self.frames[2]
        self.assertEqual(p3_shared.stat().st_nlink, 3)

        pins_file = self.dest / ".retention-pins.json"
        pins_file.write_bytes(framing.canonical_json({"version": 1, "pinned_point_ids": [p2]}))
        pins_file.chmod(0o600)
        pinned_plan, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        self.assertTrue(pinned_plan["dry_run"])
        self.assertEqual([c["run_id"] for c in pinned_plan["candidates"]], [p1])

        anchored_plan, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                                     "--active-anchor", p1)
        self.assertEqual(anchored_plan["candidates"], [])

        pins_file.unlink()
        plan, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        self.assertEqual({c["run_id"] for c in plan["candidates"]}, {p1, p2})

        # --verify-only scrubs surviving points under lock without deleting
        vonly, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                             "--verify-only", "--confirm-plan", plan["plan_sha256"],
                             "--camera-scratch-dir", str(self.scratch))
        self.assertTrue(vonly["ok"])
        self.assertTrue(vonly["verify_only"])
        self.assertEqual(vonly["surviving_points_verified"], 1)
        self.assertTrue((self.dest / f"point-{p1}").exists())

        # Wrong confirm_plan fails closed with zero deletions
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", "0" * 64,
                                        "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "PLAN_MISMATCH")

        # Apply with exact plan_sha256 via orchestrated session
        applied, _ = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                            "--apply", "--confirm-plan", plan["plan_sha256"],
                                            "--camera-scratch-dir", str(self.scratch))
        self.assertTrue(applied["ok"])
        self.assertEqual(applied["surviving_points_verified"], 1)
        self.assertEqual([d["run_id"] for d in applied["deleted_points"]], [p1, p2])
        self.assertEqual(applied["reclaimed_bytes"], plan["reclaimable_bytes_estimate"])
        self.assertEqual(p3_shared.stat().st_nlink, 1)
        self.assertEqual(p3_shared.read_bytes(), b"C" * 300)
        empty_plan_sha = prune.compute_plan_sha256(
            [{"run_id": p3, "manifest_sha256": json.loads((self.dest / f"receipt-{p3}.json").read_bytes())["manifest_sha256"]}],
            [],
        )
        vsole, _ = self.call("prune", "--dest", str(self.dest), "--verify-only",
                             "--confirm-plan", empty_plan_sha,
                             "--camera-scratch-dir", str(self.scratch))
        self.assertTrue(vsole["ok"])
        self.assertEqual(vsole["surviving_points_verified"], 1)
        self.assertTrue(self.call("verify", "--dest", str(self.dest), "--all")[0]["ok"])

    def test_surviving_bitrot_and_unmanifested_candidate_file_refused(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        plan, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        # Unmanifested extra file inside candidate p1 -> refused with INTEGRITY!
        stray = self.dest / f"point-{p1}" / "frames" / "2025/01/01/extra.jpg"
        stray.write_bytes(b"unmanifested")
        stray.chmod(0o600)
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", plan["plan_sha256"],
                                        "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "INTEGRITY")
        stray.unlink()

        # Bit-rot in surviving p3 -> refused with SURVIVING_POINT_CORRUPT and ZERO deletions!
        target = self.dest / f"point-{p3}" / "frames" / self.frames[3]
        orig_mtime = target.stat().st_mtime_ns
        with target.open("r+b") as stream:
            stream.write(b"X")
        os.utime(target, ns=(orig_mtime, orig_mtime))
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", plan["plan_sha256"],
                                        "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "SURVIVING_POINT_CORRUPT")
        self.assertTrue((self.dest / f"point-{p1}").exists())

    def test_explicit_point_mode_and_keep_days_older_than(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        _, err = self.call("prune", "--dest", str(self.dest), "--point", p3, success=False)
        self.assertEqual(err["code"], "PROTECTED_POINT_REFUSED")
        _, err = self.call("prune", "--dest", str(self.dest), "--point", p1,
                           "--pin", p1, success=False)
        self.assertEqual(err["code"], "PROTECTED_POINT_REFUSED")
        _, err = self.call("prune", "--dest", str(self.dest), "--point", "f" * 32, success=False)
        self.assertEqual(err["code"], "BASE_POINT_NOT_FOUND")
        self.set_inventory_ns(p1, 1735689600 * 10**9)
        self.set_inventory_ns(p2, 1736467200 * 10**9)
        self.set_inventory_ns(p3, 1737331200 * 10**9)
        plan, _ = self.call("prune", "--dest", str(self.dest),
                            "--older-than", "2025-01-05T00:00:00.000Z",
                            "--now", "2025-01-25T00:00:00.000Z")
        self.assertEqual([c["run_id"] for c in plan["candidates"]], [p1])
        plan2, _ = self.call("prune", "--dest", str(self.dest),
                             "--keep-days", "10", "--now", "2025-01-25T00:00:00.000Z")
        self.assertEqual({c["run_id"] for c in plan2["candidates"]}, {p1, p2})

    def test_c13_lock_and_c14_scratch_flock_contention(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        plan, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")

        lock_path = self.dest / ".c13-backup.lock"
        with lock_path.open("r+b") as lock_file:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                                "--apply", "--confirm-plan", plan["plan_sha256"],
                                                "--camera-scratch-dir", str(self.scratch), success=False)
                self.assertEqual(err["code"], "DESTINATION_BUSY")
            finally:
                fcntl.flock(lock_file, fcntl.LOCK_UN)

        # Shared LOCK_SH on dest_root held by C14 restore_stage mutually excludes prune --apply even with another scratch dir (#5)!
        dest_holder = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY); "
             "fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB); print('shared', flush=True); sys.stdin.read()",
             str(self.dest)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(dest_holder.stdout.readline().strip(), "shared")
            _, err_sh = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                               "--apply", "--confirm-plan", plan["plan_sha256"],
                                               "--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(err_sh["code"], "DESTINATION_BUSY")
        finally:
            dest_holder.stdin.close()
            dest_holder.wait(timeout=5)
            dest_holder.stdout.close()
            dest_holder.stderr.close()

        scratch = self.root / "c14_scratch"
        scratch.mkdir(mode=0o700)
        sst = os.stat(scratch)
        dst_st = os.stat(self.dest)
        rid_hex = "b" * 32
        mid_hex = "c" * 32
        sha_a = "a" * 64
        (scratch / "restore-receipt.json").write_bytes(framing.canonical_json({
            "version": 1, "status": "VERIFIED_SCRATCH_RESTORE", "restore_id": rid_hex,
            "run_id": p3, "source_status": "VERIFIED_RAW_CAMERA_POINT",
            "source_manifest_sha256": sha_a, "source_dest_key": [dst_st.st_dev, dst_st.st_ino],
            "source_dest_ancestors": [[dst_st.st_dev, dst_st.st_ino]],
            "source_dest_mount_major_minor": "0:1",
            "source_dest_mount_relpath_sha256": sha_a, "source_dest_mount_prefix_sha256s": [sha_a],
            "manifest_sha256": sha_a, "files": 2, "bytes": 100,
            "inventory_ns": 1000, "staged_ns": 2000,
            "hashes_verified": True, "disjoint_inodes_verified": True, "nlink_one_verified": True,
        }))
        (scratch / "restore-receipt.json").chmod(0o600)
        ident = {
            "dev": sst.st_dev, "ino": sst.st_ino, "root_sha256": sha_a,
            "mount_major_minor": "0:1", "mount_relpath_sha256": sha_a,
        }
        (scratch / "merge-journal.json").write_bytes(framing.canonical_json({
            "version": 1, "merge_id": mid_hex, "status": "completed", "run_id": p3,
            "restore_id": rid_hex, "manifest_sha256": sha_a, "plan_sha256": sha_a,
            "scratch_identity": ident, "target_identity": ident,
            "plan_states": "00", "completed_mask": "11",
            "last_error": None, "started_ns": 1000, "updated_ns": 2000,
        }))
        (scratch / "merge-journal.json").chmod(0o600)
        c14_lock = scratch / ".c14-restore.lock"
        c14_lock.write_bytes(b"")
        c14_lock.chmod(0o600)

        holder = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl, sys; f = open(sys.argv[1]); fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); "
             "print('locked', flush=True); sys.stdin.read()", str(c14_lock)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "locked")
            _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                            "--camera-scratch-dir", str(scratch),
                                            "--apply", "--confirm-plan", plan["plan_sha256"], success=False)
            self.assertEqual(err["code"], "ACTIVE_RESTORE_LOCK")
        finally:
            holder.stdin.close()
            holder.wait(timeout=5)
            holder.stdout.close()
            holder.stderr.close()

        # Once flock released on completed scratch, HoldCameraScratchLocks holds LOCK_SH cleanly!
        with prune.HoldCameraScratchLocks([str(scratch)], hold_locks=True):
            # A competing exclusive flock must fail while HoldCameraScratchLocks holds LOCK_SH!
            with c14_lock.open("r+b") as probe:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_crash_recovery_journal_authority_and_stray_retiring_refusal(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        # Stray unjournaled retiring-point-<latest> alongside live latest point MUST be reported corrupt in status and refused by recovery!
        stray_retiring = self.dest / f"retiring-point-{p3}"
        stray_retiring.mkdir(mode=0o700)
        status_stray, _ = self.call("status", "--dest", str(self.dest))
        self.assertIn(p3, [c["run_id"] for c in status_stray["corrupt_points"]])
        _, err = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "INTEGRITY")
        self.assertTrue((self.dest / f"point-{p3}").exists())
        self.assertTrue((self.dest / f"receipt-{p3}.json").exists())
        stray_retiring.rmdir()

        # Both point & receipt renamed WITHOUT valid journal MUST be reported corrupt by status (never ignored as clean)!
        (self.dest / f"point-{p1}").rename(self.dest / f"retiring-point-{p1}")
        (self.dest / f"receipt-{p1}.json").rename(self.dest / f"retiring-receipt-{p1}.json")
        status_unjournaled, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual([c["run_id"] for c in status_unjournaled["corrupt_points"]], [p1])
        self.assertEqual(status_unjournaled["retiring_points"], [])
        (self.dest / f"retiring-point-{p1}").rename(self.dest / f"point-{p1}")
        (self.dest / f"retiring-receipt-{p1}.json").rename(self.dest / f"receipt-{p1}.json")

        # Crash State A: journal exists BEFORE rename (live point + receipt intact) -> recovery aborts retirement cleanly without deleting!
        pst1 = os.stat(self.dest / f"point-{p1}")
        rst1 = os.stat(self.dest / f"receipt-{p1}.json")
        r1_obj = json.loads((self.dest / f"receipt-{p1}.json").read_bytes())
        jpath = self.dest / ".c15-prune-journal.json"
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": r1_obj["manifest_sha256"],
            "point_ino": pst1.st_ino, "receipt_ino": rst1.st_ino, "phase": "retiring",
            "allowed_paths": ["expected.json", "frames", "source-index.json"],
            "entry_identities": {
                "expected.json": {"ino": 1, "is_dir": False},
                "frames": {"ino": 2, "is_dir": True},
                "source-index.json": {"ino": 3, "is_dir": False},
            },
        }))
        jpath.chmod(0o600)
        rec_a, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertEqual(rec_a["recovered_points"], [])
        self.assertFalse(jpath.exists())
        self.assertTrue((self.dest / f"point-{p1}").exists())
        self.assertTrue((self.dest / f"receipt-{p1}.json").exists())

        # Recovery refuses missing --camera-scratch-dir (SCRATCH_INSPECTION_REQUIRED) and illegal retiring-point-without-receipt state!
        _, err = self.call_recover(success=False)
        self.assertEqual(err["code"], "SCRATCH_INSPECTION_REQUIRED")

        # Illegal state: retiring-point-p1 + journal present, NEITHER receipt-p1.json NOR retiring-receipt-p1.json present!
        (self.dest / f"point-{p1}").rename(self.dest / f"retiring-point-{p1}")
        orig_r1 = (self.dest / f"receipt-{p1}.json").read_bytes()
        (self.dest / f"receipt-{p1}.json").unlink()
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": r1_obj["manifest_sha256"],
            "point_ino": pst1.st_ino, "receipt_ino": rst1.st_ino, "phase": "retiring",
            "allowed_paths": ["expected.json", "frames", "source-index.json"],
            "entry_identities": {
                "expected.json": {"ino": 1, "is_dir": False},
                "frames": {"ino": 2, "is_dir": True},
                "source-index.json": {"ino": 3, "is_dir": False},
            },
        }))
        jpath.chmod(0o600)
        _, err = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "INTEGRITY")
        # Restore p1 cleanly for subsequent crash tests
        jpath.unlink()
        (self.dest / f"retiring-point-{p1}").rename(self.dest / f"point-{p1}")
        (self.dest / f"receipt-{p1}.json").write_bytes(orig_r1)
        (self.dest / f"receipt-{p1}.json").chmod(0o600)

        # Crash State B: crash between point rename and receipt rename -> status stays clean, backup passes, recovery finishes cleanup!
        plan, _ = self.call("prune", "--dest", str(self.dest), "--point", p1)
        orig_rename = prune.receiver.rename_exclusive
        calls = [0]

        def fail_second_rename(*args, **kwargs):
            calls[0] += 1
            if calls[0] == 2:
                raise OSError(errno.EIO, "crash between renames")
            return orig_rename(*args, **kwargs)

        with patch.object(prune.receiver, "rename_exclusive", side_effect=fail_second_rename):
            partial, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--point", p1,
                                                  "--apply", "--confirm-plan", plan["plan_sha256"],
                                                  "--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(err["code"], "PRUNE_IO_FAILED")
            self.assertTrue(partial["mutated"])

        status, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status["corrupt_points"], [])
        self.assertEqual(status["incomplete_publications"], [])
        self.assertEqual(status["retiring_points"], [p1])
        self.assertTrue(self.call("verify", "--dest", str(self.dest), "--all")[0]["ok"])
        self.backup()

        rec_b, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertEqual([r["run_id"] for r in rec_b["recovered_points"]], [p1])
        self.assertFalse((self.dest / f"retiring-point-{p1}").exists())
        self.assertFalse((self.dest / f"receipt-{p1}.json").exists())
        self.assertFalse(jpath.exists())

        # Crash State C: ENOSPC mid-unlink on FIRST point reports incremental reclaimed_bytes + mutated=True!
        plan2, _ = self.call("prune", "--dest", str(self.dest), "--point", p2)
        orig_unlink = os.unlink
        hits = [0]

        def fail_mid_tree(path_name, *args, **kwargs):
            hits[0] += 1
            if hits[0] == 2:
                raise OSError(errno.ENOSPC, "enospc mid-tree")
            return orig_unlink(path_name, *args, **kwargs)

        with patch.object(prune.os, "unlink", side_effect=fail_mid_tree):
            partial2, err2 = self.call_orchestrated("prune", "--dest", str(self.dest), "--point", p2,
                                                    "--apply", "--confirm-plan", plan2["plan_sha256"],
                                                    "--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(err2["code"], "DISK_FULL")
            self.assertTrue(partial2["mutated"])
            self.assertGreater(partial2["reclaimed_bytes"], 0)
            self.assertGreaterEqual(partial2["failed_points"][0]["files_unlinked"], 1)

        status2, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status2["corrupt_points"], [])
        self.assertEqual(status2["retiring_points"], [p2])
        rec_c, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertEqual([r["run_id"] for r in rec_c["recovered_points"]], [p2])

        # Genuine missing point WITHOUT journal is STILL flagged corrupt!
        (self.dest / f"point-{p3}").rename(self.root / "stolen")
        status3, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual([c["run_id"] for c in status3["corrupt_points"]], [p3])

    def test_bundle_includes_prune_and_runs_end_to_end(self):
        p1, p2, p3 = self.create_three_hardlinked_points()
        pyz = self.root / "cam.pyz"
        bundle_res, _ = self.call("bundle", "--output", str(pyz))
        self.assertIn("prune.py", bundle_res["modules"])
        self.assertIn("prune_scratch.py", bundle_res["modules"])
        base = ["/usr/bin/python3", "-I", "-S", "-B", str(pyz)]
        dry = json.loads(subprocess.run(base + ["prune", "--dest", str(self.dest), "--point", p1],
                                        check=True, capture_output=True, text=True).stdout)
        p1_sha = dry["candidates"][0]["manifest_sha256"]
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            write_checkpoint(p1, p1_sha)
            os.set_inheritable(lfd, True)
            os.set_inheritable(self.sched_fd, True)
            out_lines = subprocess.run(
                base + ["prune", "--dest", str(self.dest), "--point", p1,
                        "--apply", "--authorize-each-point", "--confirm-plan", dry["plan_sha256"],
                        "--apply-id", aid, "--audit-dir", adir, "--audit-run-lock-fd", str(lfd),
                        "--schedule-state-dir", str(self.sched_dir), "--schedule-fence-fd", str(self.sched_fd),
                        "--mount-witness-file", str(self.witness_file),
                        "--camera-scratch-dir", str(self.scratch)],
                input=json.dumps({
                    "command": "retire", "apply_id": aid, "plan_sha256": dry["plan_sha256"],
                    "run_id": p1, "manifest_sha256": p1_sha,
                }) + "\n",
                pass_fds=(lfd, self.sched_fd),
                check=True, capture_output=True, text=True,
            ).stdout.strip().splitlines()
        done = json.loads(out_lines[-1])["result"]
        self.assertTrue(done["ok"])
        self.assertEqual([d["run_id"] for d in done["deleted_points"]], [p1])

    def test_empty_and_missing_scratch_fence_recovery_scrub_subset_pins_sigint_and_auth_session(self):
        import io
        import signal
        from raw_camera_backup import restore_stage

        p1, p2, p3 = self.create_three_hardlinked_points()

        # 1. Missing configured scratch root FAILS CLOSED (never treated as clean)!
        missing_scratch = self.root / "does-not-exist-scratch"
        plan_all, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        _, err = self.call_orchestrated("prune", "--dest", str(self.dest), "--keep-last", "1",
                                        "--apply", "--confirm-plan", plan_all["plan_sha256"],
                                        "--camera-scratch-dir", str(missing_scratch), success=False)
        self.assertEqual(err["code"], "ACTIVE_RESTORE_LOCK")

        # 2. Empty configured scratch root creates and holds shared .c14-restore.lock blocking C14 restore_stage!
        empty_scratch = self.root / "empty-scratch"
        empty_scratch.mkdir(mode=0o700)
        with prune.HoldCameraScratchLocks([str(empty_scratch)], hold_locks=True):
            self.assertTrue((empty_scratch / ".c14-restore.lock").exists())
            dfd = os.open(str(empty_scratch), os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaises(restore_stage.RestoreError) as cm:
                    restore_stage.acquire_scratch_lock(dfd, create=True)
                self.assertEqual(cm.exception.code, "SCRATCH_BUSY")
            finally:
                os.close(dfd)
        # After release, C14 restore_stage cleanly accepts the scratch dir containing only .c14-restore.lock!
        staged = restore_stage.stage_restore(str(self.dest), str(empty_scratch), point=p3,
                                             min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(staged["run_id"], p3)

        # 3. Orchestrated multi-point prune rechecks .retention-pins.json before EACH retirement AND cleans up unretired journal (#14)!
        orig_retire = prune._retire_and_delete_point
        pinned_after_first = [False]

        def pin_p2_after_p1(guard, point, candidate_identity, file_pins, scratch_locks, progress,
                            survivor_records=(), unlinked_inodes=None, q_ctx=None):
            res = orig_retire(guard, point, candidate_identity, file_pins, scratch_locks, progress,
                              survivor_records, unlinked_inodes=unlinked_inodes, q_ctx=q_ctx)
            if not pinned_after_first[0]:
                pinned_after_first[0] = True
                pin_file = self.dest / ".retention-pins.json"
                pin_file.write_bytes(framing.canonical_json({"version": 1, "pinned_point_ids": [p2]}))
                pin_file.chmod(0o600)
            return res

        with patch.object(prune, "_retire_and_delete_point", side_effect=pin_p2_after_p1):
            partial_pin, err_pin = self.call_orchestrated(
                "prune", "--dest", str(self.dest), "--keep-last", "1",
                "--apply", "--confirm-plan", plan_all["plan_sha256"],
                "--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(err_pin["code"], "PLAN_MISMATCH")
            self.assertTrue(partial_pin["mutated"])
            self.assertEqual([d["run_id"] for d in partial_pin["deleted_points"]], [p1])
        self.assertTrue((self.dest / f"point-{p2}").exists())
        self.assertFalse((self.dest / prune.PRUNE_JOURNAL_FILENAME).exists())
        (self.dest / ".retention-pins.json").unlink()

        # 4. Recovery enforces full-frame survivor scrub, durable allowed_paths subset, AND partial-result on ENOSPC!
        plan_p2, _ = self.call("prune", "--dest", str(self.dest), "--point", p2)
        orig_unlink = os.unlink
        hits = [0]

        def crash_mid_p2(path_name, *args, **kwargs):
            hits[0] += 1
            if hits[0] == 2:
                raise OSError(errno.ENOSPC, "crash")
            return orig_unlink(path_name, *args, **kwargs)

        with patch.object(prune.os, "unlink", side_effect=crash_mid_p2):
            self.call_orchestrated("prune", "--dest", str(self.dest), "--point", p2,
                                   "--apply", "--confirm-plan", plan_p2["plan_sha256"],
                                   "--camera-scratch-dir", str(self.scratch), success=False)

        # 4a. Unmanifested file inserted into retiring-point-p2 after crash MUST be refused and NEVER deleted!
        intruder = self.dest / f"retiring-point-{p2}" / "intruder.bin"
        intruder.write_bytes(b"keep-me")
        intruder.chmod(0o600)
        _, err_sub = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_sub["code"], "UNSAFE_ENTRY")
        self.assertTrue(intruder.exists())
        intruder.unlink()

        # 4b. Same-size bit-rot on sole surviving point p3 blocks recovery cleanup!
        p3_frame = self.dest / f"point-{p3}" / "frames" / self.frames[3]
        orig_bytes = p3_frame.read_bytes()
        st = p3_frame.stat()
        p3_frame.write_bytes(b"X" * len(orig_bytes))
        os.utime(p3_frame, ns=(st.st_atime_ns, st.st_mtime_ns))
        _, err_rot = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err_rot["code"], "SURVIVING_POINT_CORRUPT")
        self.assertTrue((self.dest / f"retiring-point-{p2}").exists())
        p3_frame.write_bytes(orig_bytes)
        os.utime(p3_frame, ns=(st.st_atime_ns, st.st_mtime_ns))

        # 4c. Recovery ENOSPC after unlinking files emits structured partial_result with reclaimed_bytes!
        rec_hits = [0]

        def fail_rec_unlink(path_name, *args, **kwargs):
            rec_hits[0] += 1
            if rec_hits[0] == 2:
                raise OSError(errno.ENOSPC, "recovery enospc")
            return orig_unlink(path_name, *args, **kwargs)

        with patch.object(prune.os, "unlink", side_effect=fail_rec_unlink):
            rec_partial, rec_err = self.call_recover("--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(rec_err["code"], "DISK_FULL")
            self.assertTrue(rec_partial["partial"])
            self.assertTrue(rec_partial["mutated"])
            self.assertGreaterEqual(rec_partial["failed_points"][0]["files_unlinked"], 1)

        # Finish recovery cleanly!
        rec_done, _ = self.call_recover("--camera-scratch-dir", str(self.scratch))
        self.assertEqual(rec_done["surviving_points_verified"], 1)
        self.assertEqual([r["run_id"] for r in rec_done["recovered_points"]], [p2])

        # 5. Persistent --authorize-each-point session scrubs ONCE and supports per-point parent handshake & abort!
        self.write_frame(self.frames[0], b"E" * 100)
        p4 = self.backup()
        self.write_frame(self.frames[1], b"F" * 100)
        p5 = self.backup()
        plan_sess, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1")
        p3_sha = next(c["manifest_sha256"] for c in plan_sess["candidates"] if c["run_id"] == p3)
        ev_buf = io.StringIO()
        scrub_calls = [0]
        orig_scrub = prune._scrub_surviving_points

        def count_scrub(*args, **kwargs):
            scrub_calls[0] += 1
            return orig_scrub(*args, **kwargs)

        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            write_checkpoint(p3, p3_sha)
            cmd_buf = io.StringIO(
                json.dumps({
                    "command": "retire", "apply_id": aid, "plan_sha256": plan_sess["plan_sha256"],
                    "run_id": p3, "manifest_sha256": p3_sha,
                }) + "\n"
                + json.dumps({"command": "abort"}) + "\n"
            )
            with patch.object(prune, "_scrub_surviving_points", side_effect=count_scrub):
                with self.assertRaises(prune.PruneError) as cm:
                    prune.prune_points(
                        str(self.dest), keep_last=1, apply_changes=True, authorize_each_point=True,
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                        confirm_plan=plan_sess["plan_sha256"], camera_scratch_dirs=[str(self.scratch)],
                        mount_witness=self.witness, event_stream=ev_buf, command_stream=cmd_buf,
                    )
        self.assertEqual(cm.exception.code, "CANCELLED")
        self.assertEqual(scrub_calls[0], 1)
        events = [json.loads(line) for line in ev_buf.getvalue().strip().splitlines()]
        self.assertEqual([e["event"] for e in events],
                         ["preflight_ready", "ready_for_point", "point_deleted", "ready_for_point", "final"])
        self.assertFalse((self.dest / f"point-{p3}").exists())
        self.assertTrue((self.dest / f"point-{p4}").exists())
        self.assertTrue((self.dest / f"point-{p5}").exists())

        # 6. SIGINT installs structured CANCELLED handler and restores prior SIGINT/SIGTERM handlers!
        prev_int = signal.getsignal(signal.SIGINT)
        prev_term = signal.getsignal(signal.SIGTERM)

        def raise_sigint(*args, **kwargs):
            os.kill(os.getpid(), signal.SIGINT)

        with patch.object(prune, "prune_points", side_effect=raise_sigint):
            _, err_int = self.call("prune", "--dest", str(self.dest), "--keep-last", "1", success=False)
            self.assertEqual(err_int["code"], "CANCELLED")
        self.assertEqual(signal.getsignal(signal.SIGINT), prev_int)
        self.assertEqual(signal.getsignal(signal.SIGTERM), prev_term)

        # 7. Unicode + spaces in camera frame filenames work cleanly through journaled prune & crash recovery (#8),
        #    and .c14-restore.lock retains a stable inode across operations (#9)!
        unicode_frame = "2025/01/01/cam café 1_20250101000006.jpg"
        self.write_frame(unicode_frame, b"U" * 120)
        p6 = self.backup()
        self.write_frame("2025/01/01/cam café 1_20250101000007.jpg", b"V" * 120)
        p7 = self.backup()
        stable_scratch = self.root / "stable-lock-scratch"
        stable_scratch.mkdir(mode=0o700)
        with prune.HoldCameraScratchLocks([str(stable_scratch)], hold_locks=True):
            ino_first = os.stat(stable_scratch / ".c14-restore.lock").st_ino
        self.assertTrue((stable_scratch / ".c14-restore.lock").exists())
        with prune.HoldCameraScratchLocks([str(stable_scratch)], hold_locks=True):
            ino_second = os.stat(stable_scratch / ".c14-restore.lock").st_ino
        self.assertEqual(ino_first, ino_second)

        plan_uni, _ = self.call("prune", "--dest", str(self.dest), "--point", p6)
        hits_uni = [0]

        def crash_uni_unlink(path_name, *args, **kwargs):
            hits_uni[0] += 1
            if hits_uni[0] == 2:
                raise OSError(errno.ENOSPC, "crash unicode")
            return orig_unlink(path_name, *args, **kwargs)

        with patch.object(prune.os, "unlink", side_effect=crash_uni_unlink):
            self.call_orchestrated("prune", "--dest", str(self.dest), "--point", p6,
                                   "--apply", "--confirm-plan", plan_uni["plan_sha256"],
                                   "--camera-scratch-dir", str(stable_scratch), success=False)
        status_uni, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status_uni["corrupt_points"], [])
        self.assertEqual(status_uni["retiring_points"], [p6])
        rec_uni, _ = self.call_recover("--camera-scratch-dir", str(stable_scratch))
        self.assertEqual([r["run_id"] for r in rec_uni["recovered_points"]], [p6])

        # 8. Deferred cancellation during rename/unlink (#13) and interruption during point_deleted emit (#14)
        #    never lose mutation state or double-count reclaimed_bytes!
        plan_p4, _ = self.call("prune", "--dest", str(self.dest), "--point", p4)
        p4_sha = plan_p4["candidates"][0]["manifest_sha256"]
        orig_emit = prune._emit_event

        def fail_on_point_deleted(stream, payload):
            if payload.get("event") == "point_deleted":
                raise prune.PruneError("CANCELLED")
            return orig_emit(stream, payload)

        ev_buf2 = io.StringIO()
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            write_checkpoint(p4, p4_sha)
            cmd_buf2 = io.StringIO(json.dumps({
                "command": "retire", "apply_id": aid, "plan_sha256": plan_p4["plan_sha256"],
                "run_id": p4, "manifest_sha256": p4_sha,
            }) + "\n")
            with patch.object(prune, "_emit_event", side_effect=fail_on_point_deleted):
                with self.assertRaises(prune.PruneError) as cm2:
                    prune.prune_points(
                        str(self.dest), explicit_points=[p4], apply_changes=True, authorize_each_point=True,
                        apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                        confirm_plan=plan_p4["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                        mount_witness=self.witness, event_stream=ev_buf2, command_stream=cmd_buf2,
                    )
        self.assertEqual(cm2.exception.code, "CANCELLED")
        part2 = cm2.exception.partial_result
        self.assertEqual([d["run_id"] for d in part2["deleted_points"]], [p4])
        self.assertEqual(part2["failed_points"], [])
        self.assertEqual(part2["reclaimed_bytes"], part2["deleted_points"][0]["reclaimed_bytes"])
        self.assertTrue((self.dest / f"point-{p7}").exists())

        # 9. Malformed command after deleting a point emits final partial preserving accumulated progress (#10)!
        self.write_frame(self.frames[0], b"W" * 100)
        p8 = self.backup()
        self.write_frame(self.frames[1], b"X" * 100)
        p9 = self.backup()
        plan_p78, _ = self.call("prune", "--dest", str(self.dest), "--point", p7, "--point", p8)
        p7_sha = next(c["manifest_sha256"] for c in plan_p78["candidates"] if c["run_id"] == p7)
        ev_buf3 = io.StringIO()
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            write_checkpoint(p7, p7_sha)
            cmd_buf3 = io.StringIO(json.dumps({
                "command": "retire", "apply_id": aid, "plan_sha256": plan_p78["plan_sha256"],
                "run_id": p7, "manifest_sha256": p7_sha,
            }) + "\n{bad-json\n")
            with self.assertRaises(prune.PruneError) as cm3:
                prune.prune_points(
                    str(self.dest), explicit_points=[p7, p8], apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan=plan_p78["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                    mount_witness=self.witness, event_stream=ev_buf3, command_stream=cmd_buf3,
                )
        self.assertEqual(cm3.exception.code, "INVALID_ARGUMENT")
        self.assertEqual([d["run_id"] for d in cm3.exception.partial_result["deleted_points"]], [p7])
        self.assertEqual(cm3.exception.partial_result["failed_points"], [])
        self.assertTrue(any(p["run_id"] == p8 for p in cm3.exception.partial_result["preserved_points"]))
        self.assertTrue((self.dest / f"point-{p8}").exists())
        self.assertTrue((self.dest / f"point-{p9}").exists())
        ev3 = [json.loads(line) for line in ev_buf3.getvalue().strip().splitlines()]
        self.assertEqual(ev3[-1]["event"], "final")
        self.assertEqual([d["run_id"] for d in ev3[-1]["result"]["deleted_points"]], [p7])

        # 10. Recovery receipt rename_exclusive failure after on-disk move reconciles inode -> mutated=True (#12)!
        from raw_camera_backup import prune_scratch, receiver
        p10 = self.backup()
        self.write_frame(self.frames[0], b"Z" * 100)
        _p11 = self.backup()
        rec_name = f"receipt-{p10}.json"
        pt_name = f"point-{p10}"
        ret_pt = f"retiring-{pt_name}"
        ret_rec = f"retiring-{rec_name}"
        pt_stat = (self.dest / pt_name).stat()
        rec_stat = (self.dest / rec_name).stat()
        allowed = []
        identities = {}
        for walk_root, dirs, files in os.walk(self.dest / pt_name):
            rel_base = os.path.relpath(walk_root, self.dest / pt_name)
            for name in dirs:
                rel = name if rel_base == "." else f"{rel_base}/{name}"
                allowed.append(rel)
                identities[rel] = {"ino": os.stat(os.path.join(walk_root, name)).st_ino, "is_dir": True}
            for name in files:
                rel = name if rel_base == "." else f"{rel_base}/{name}"
                allowed.append(rel)
                identities[rel] = {"ino": os.stat(os.path.join(walk_root, name)).st_ino, "is_dir": False}
        (self.dest / pt_name).rename(self.dest / ret_pt)
        journal_doc = {
            "version": 1, "run_id": p10,
            "manifest_sha256": json.loads((self.dest / rec_name).read_text())["manifest_sha256"],
            "point_ino": pt_stat.st_ino, "receipt_ino": rec_stat.st_ino, "phase": "retiring",
            "allowed_paths": sorted(allowed), "entry_identities": identities,
        }
        (self.dest / prune.PRUNE_JOURNAL_FILENAME).write_text(json.dumps(journal_doc))
        os.chmod(self.dest / prune.PRUNE_JOURNAL_FILENAME, 0o600)
        orig_rename_ex = receiver.rename_exclusive

        def rename_then_fail(dest_root, src, dst, **kwargs):
            orig_rename_ex(dest_root, src, dst, **kwargs)
            raise prune.PruneError("PRUNE_IO_FAILED")

        with self.audit_coordinator() as (aid_r, adir_r, lfd_r, write_cp_r):
            write_cp_r(p10, journal_doc["manifest_sha256"])
            with patch.object(receiver, "rename_exclusive", side_effect=rename_then_fail):
                with self.assertRaises(prune.PruneError) as cm_rec:
                    prune.prune_points(
                        str(self.dest), recover_retiring=True, apply_changes=True,
                        apply_id=aid_r, audit_dir=adir_r, audit_run_lock_fd=lfd_r,
                        schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                        camera_scratch_dirs=[str(stable_scratch)], mount_witness=self.witness,
                    )
            self.assertEqual(cm_rec.exception.code, "PRUNE_IO_FAILED")
            self.assertTrue(cm_rec.exception.partial_result["mutated"])
            self.assertTrue((self.dest / ret_rec).exists())
            # Finish recovery cleanly now that receipt was moved
            done_rec = prune.prune_points(
                str(self.dest), recover_retiring=True, apply_changes=True,
                apply_id=aid_r, audit_dir=adir_r, audit_run_lock_fd=lfd_r,
                schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                camera_scratch_dirs=[str(stable_scratch)], mount_witness=self.witness,
            )
        self.assertTrue(done_rec["ok"])
        self.assertEqual([r["run_id"] for r in done_rec["recovered_points"]], [p10])
        self.assertTrue(callable(prune_scratch.recover_retiring))

        # 11. In --authorize-each-point mode, BOTH candidate-tree traversal AND survivor revalidation run BEFORE
        #     ready_for_point, NEVER after parent authorizes retirement (eliminates post-grant revocation window)!
        self.write_frame(self.frames[0], b"Q" * 100)
        p12 = self.backup()
        self.write_frame(self.frames[1], b"R" * 100)
        _p13 = self.backup()
        plan_p12, _ = self.call("prune", "--dest", str(self.dest), "--point", p12)
        p12_sha = plan_p12["candidates"][0]["manifest_sha256"]
        order = []
        orig_validate = prune._validate_point_tree_and_collect_inodes
        orig_reval = prune.revalidate_camera_survivors
        orig_emit = prune._emit_event
        orig_read = prune._read_parent_command

        def spy_validate(*a, **kw):
            order.append("validate_tree")
            return orig_validate(*a, **kw)

        def spy_reval(*a, **kw):
            order.append("revalidate_survivors")
            return orig_reval(*a, **kw)

        def spy_emit(stream, payload):
            if payload.get("event") in ("ready_for_point", "point_deleted"):
                order.append(payload["event"])
            return orig_emit(stream, payload)

        def spy_read(stream):
            cmd = orig_read(stream)
            order.append(f"cmd:{cmd.get('command')}")
            return cmd

        ev_ord = io.StringIO()
        with self.audit_coordinator() as (aid, adir, lfd, write_checkpoint):
            # Missing pending_point in retention-audit.json refuses retirement with ORCHESTRATOR_REQUIRED!
            write_checkpoint(p12, p12_sha, include_pending=False)
            cmd_no_pending = io.StringIO(json.dumps({
                "command": "retire", "apply_id": aid, "plan_sha256": plan_p12["plan_sha256"],
                "run_id": p12, "manifest_sha256": p12_sha,
            }) + "\n")
            with self.assertRaises(prune.PruneError) as cm_np:
                prune.prune_points(
                    str(self.dest), explicit_points=[p12], apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan=plan_p12["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                    mount_witness=self.witness, event_stream=io.StringIO(), command_stream=cmd_no_pending,
                )
            self.assertEqual(cm_np.exception.code, "ORCHESTRATOR_REQUIRED")
            self.assertTrue((self.dest / f"point-{p12}").exists())

            write_checkpoint(p12, p12_sha, include_pending=True)
            cmd_ord = io.StringIO(json.dumps({
                "command": "retire", "apply_id": aid, "plan_sha256": plan_p12["plan_sha256"],
                "run_id": p12, "manifest_sha256": p12_sha,
            }) + "\n")
            with (patch.object(prune, "_validate_point_tree_and_collect_inodes", side_effect=spy_validate),
                  patch.object(prune, "revalidate_camera_survivors", side_effect=spy_reval),
                  patch.object(prune, "_emit_event", side_effect=spy_emit),
                  patch.object(prune, "_read_parent_command", side_effect=spy_read)):
                res_ord = prune.prune_points(
                    str(self.dest), explicit_points=[p12], apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan=plan_p12["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                    mount_witness=self.witness, event_stream=ev_ord, command_stream=cmd_ord,
                )
        self.assertTrue(res_ord["ok"])
        ready_idx = order.index("ready_for_point")
        retire_idx = order.index("cmd:retire")
        self.assertIn("validate_tree", order[:ready_idx])
        self.assertIn("revalidate_survivors", order[:ready_idx])
        self.assertNotIn("validate_tree", order[retire_idx:])
        self.assertNotIn("revalidate_survivors", order[retire_idx:])

        # 12. JSON null mount witness is rejected (NEVER disables witness verification)!
        null_witness = self.root / "null-witness.json"
        null_witness.write_text("null\n")
        os.chmod(null_witness, 0o600)
        _, err_null = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                                "--mount-witness-file", str(null_witness), success=False)
        self.assertEqual(err_null["code"], "MOUNT_WITNESS_MISMATCH")

        # 13. Pre-auth journal is written BEFORE ready_for_point and cleanly unlinked on abort;
        #     recovery refuses caller --pin, --active-anchor, .retention-pins.json, replaced frame inode,
        #     incomplete publications, and newest-point-disappeared!
        self.write_frame(self.frames[0], b"A1" * 60)
        p14 = self.backup()
        self.write_frame(self.frames[1], b"B2" * 60)
        p15 = self.backup()
        plan_p14, _ = self.call("prune", "--dest", str(self.dest), "--point", p14)
        ev_ab = io.StringIO()
        cmd_ab = io.StringIO(json.dumps({"command": "abort"}) + "\n")
        with self.audit_coordinator() as (aid, adir, lfd, _):
            res_ab = prune.prune_points(
                str(self.dest), explicit_points=[p14], apply_changes=True, authorize_each_point=True,
                apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                confirm_plan=plan_p14["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                mount_witness=self.witness, event_stream=ev_ab, command_stream=cmd_ab,
            )
        self.assertTrue(res_ab["aborted"])
        self.assertFalse((self.dest / prune.PRUNE_JOURNAL_FILENAME).exists())

        # Create real retiring state for p14 (with p15 newer on disk)
        pt14 = self.dest / f"point-{p14}"
        rc14 = self.dest / f"receipt-{p14}.json"
        pt14_st, rc14_st = pt14.stat(), rc14.stat()
        rc14_obj = json.loads(rc14.read_text())
        all14, id14 = [], {}
        for wr, ds, fs_list in os.walk(pt14):
            rb = os.path.relpath(wr, pt14)
            for nm in ds:
                rl = nm if rb == "." else f"{rb}/{nm}"
                all14.append(rl)
                id14[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": True}
            for nm in fs_list:
                rl = nm if rb == "." else f"{rb}/{nm}"
                all14.append(rl)
                id14[rl] = {"ino": os.stat(os.path.join(wr, nm)).st_ino, "is_dir": False}
        pt14.rename(self.dest / f"retiring-point-{p14}")
        (self.dest / prune.PRUNE_JOURNAL_FILENAME).write_text(json.dumps({
            "version": 1, "run_id": p14, "manifest_sha256": rc14_obj["manifest_sha256"],
            "point_ino": pt14_st.st_ino, "receipt_ino": rc14_st.st_ino, "phase": "retiring",
            "allowed_paths": sorted(all14), "entry_identities": id14,
        }))
        os.chmod(self.dest / prune.PRUNE_JOURNAL_FILENAME, 0o600)

        # 13a. Caller --pin (by run_id and manifest_sha256) and --active-anchor refuse destructive recovery!
        _, e_pin = self.call_recover("--camera-scratch-dir", str(stable_scratch), "--pin", p14, success=False)
        self.assertEqual(e_pin["code"], "PROTECTED_POINT_REFUSED")
        _, e_anc = self.call_recover("--camera-scratch-dir", str(stable_scratch),
                                     "--active-anchor", rc14_obj["manifest_sha256"], success=False)
        self.assertEqual(e_anc["code"], "PROTECTED_POINT_REFUSED")
        # 13b. .retention-pins.json refuses destructive recovery!
        pins_file = self.dest / ".retention-pins.json"
        pins_file.write_text(json.dumps({"version": 1, "pinned_point_ids": [p14]}))
        os.chmod(pins_file, 0o600)
        _, e_fpin = self.call_recover("--camera-scratch-dir", str(stable_scratch), success=False)
        self.assertEqual(e_fpin["code"], "PROTECTED_POINT_REFUSED")
        pins_file.unlink()
        # 13c. If newer survivor p15 disappears, retiring p14 is now newest -> PROTECTED_POINT_REFUSED!
        tmp_p15 = self.root / f"moved-point-{p15}"
        tmp_r15 = self.root / f"moved-receipt-{p15}.json"
        (self.dest / f"point-{p15}").rename(tmp_p15)
        (self.dest / f"receipt-{p15}.json").rename(tmp_r15)
        _, e_newest = self.call_recover("--camera-scratch-dir", str(stable_scratch), success=False)
        self.assertEqual(e_newest["code"], "PROTECTED_POINT_REFUSED")
        tmp_p15.rename(self.dest / f"point-{p15}")
        tmp_r15.rename(self.dest / f"receipt-{p15}.json")
        # 13d. Replacing a frame at an authorized path with a new inode is refused (replacement NEVER unlinked)!
        frame_rel = next(r for r, v in id14.items() if r.startswith("frames/") and not v["is_dir"])
        frame_path = self.dest / f"retiring-point-{p14}" / frame_rel
        orig_frame_bytes = frame_path.read_bytes()
        frame_path.unlink()
        frame_path.write_bytes(b"REPLACEMENT_DATA")
        os.chmod(frame_path, 0o600)
        _, e_swap = self.call_recover("--camera-scratch-dir", str(stable_scratch), success=False)
        self.assertEqual(e_swap["code"], "UNSAFE_ENTRY")
        self.assertTrue(frame_path.exists())
        self.assertEqual(frame_path.read_bytes(), b"REPLACEMENT_DATA")
        self.assertGreater(len(orig_frame_bytes), 0)

        # 14. Clean up p14 retiring fixture and test same-size mtime-preserved survivor tampering detection
        #     on revalidate_survivors AND post-auth pin-change journal cleanup (#6, #14)!
        (self.dest / prune.PRUNE_JOURNAL_FILENAME).unlink()
        (self.dest / f"retiring-point-{p14}").rename(self.dest / f"point-{p14}")
        frame_path_live = self.dest / f"point-{p14}" / frame_rel
        frame_path_live.write_bytes(orig_frame_bytes)
        os.chmod(frame_path_live, 0o600)
        plan_reval, _ = self.call("prune", "--dest", str(self.dest), "--point", p14)
        p15_frame = self.dest / f"point-{p15}" / "frames" / self.frames[1]
        p15_orig = p15_frame.read_bytes()
        p15_orig_st = p15_frame.stat()
        ev_rev = io.StringIO()

        class _MutatingCmd:
            def __init__(self, fpath, orig_bytes, orig_st):
                self._fpath = fpath
                self._orig_bytes = orig_bytes
                self._orig_st = orig_st
                self._step = 0

            def readline(self, _limit=-1):
                import time as _time
                self._step += 1
                if self._step == 1:
                    return json.dumps({"command": "revalidate_survivors"}) + "\n"
                if self._step == 2:
                    # Same-size overwrite with mtime restored (must STILL be caught via ctime)!
                    _time.sleep(0.02)
                    with self._fpath.open("r+b") as fh:
                        fh.write(b"Z" * len(self._orig_bytes))
                    os.utime(self._fpath, ns=(self._orig_st.st_atime_ns, self._orig_st.st_mtime_ns))
                    return json.dumps({"command": "revalidate_survivors"}) + "\n"
                return json.dumps({"command": "abort"}) + "\n"

        with self.audit_coordinator() as (aid, adir, lfd, _):
            with self.assertRaises(prune.PruneError) as cm_rev:
                prune.prune_points(
                    str(self.dest), explicit_points=[p14], apply_changes=True, authorize_each_point=True,
                    apply_id=aid, audit_dir=adir, audit_run_lock_fd=lfd,
                    schedule_state_dir=str(self.sched_dir), schedule_fence_fd=self.sched_fd,
                    confirm_plan=plan_reval["plan_sha256"], camera_scratch_dirs=[str(stable_scratch)],
                    mount_witness=self.witness, event_stream=ev_rev,
                    command_stream=_MutatingCmd(p15_frame, p15_orig, p15_orig_st),
                )
        self.assertEqual(cm_rev.exception.code, "SURVIVING_POINT_CORRUPT")
        self.assertTrue((self.dest / f"point-{p14}").exists())
        # Unretired journal MUST be cleaned up so repo is not left wedged (#14)!
        self.assertFalse((self.dest / prune.PRUNE_JOURNAL_FILENAME).exists())
        p15_frame.write_bytes(p15_orig)
        os.chmod(p15_frame, 0o600)
        os.utime(p15_frame, ns=(p15_orig_st.st_atime_ns, p15_orig_st.st_mtime_ns))


if __name__ == "__main__":
    unittest.main()
