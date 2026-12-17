import contextlib
import errno
import fcntl
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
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
        self.source.mkdir(mode=0o700)
        self.dest.mkdir(mode=0o700)
        self.scratch.mkdir(mode=0o700)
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
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--apply", success=False)
        self.assertEqual(err["code"], "CONFIRMATION_REQUIRED")
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--confirm-plan", "a" * 64, success=False)
        self.assertEqual(err["code"], "INVALID_ARGUMENT")
        # Destructive --apply rejects --now clock spoofing!
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--now", "2026-01-01T00:00:00.000Z", "--apply",
                           "--confirm-plan", "a" * 64, "--camera-scratch-dir", str(self.scratch),
                           success=False)
        self.assertEqual(err["code"], "INVALID_ARGUMENT")
        # Destructive --apply without --camera-scratch-dir or --allow-no-scratch fails closed!
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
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
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                           "--apply", "--confirm-plan", "0" * 64,
                           "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "PLAN_MISMATCH")

        # Apply with exact plan_sha256
        applied, _ = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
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
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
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
        _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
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
                _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
                                   "--apply", "--confirm-plan", plan["plan_sha256"],
                                   "--camera-scratch-dir", str(self.scratch), success=False)
                self.assertEqual(err["code"], "DESTINATION_BUSY")
            finally:
                fcntl.flock(lock_file, fcntl.LOCK_UN)

        scratch = self.root / "c14_scratch"
        scratch.mkdir(mode=0o700)
        (scratch / "restore-receipt.json").write_bytes(
            framing.canonical_json({"run_id": p3, "manifest_sha256": "a" * 64}))
        (scratch / "restore-receipt.json").chmod(0o600)
        (scratch / "merge-journal.json").write_bytes(
            framing.canonical_json({"status": "completed", "run_id": p3,
                                    "manifest_sha256": "a" * 64, "completed_mask": "11",
                                    "last_error": None}))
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
            _, err = self.call("prune", "--dest", str(self.dest), "--keep-last", "1",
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
        # Stray unjournaled retiring-point-<latest> alongside live latest point MUST be refused!
        stray_retiring = self.dest / f"retiring-point-{p3}"
        stray_retiring.mkdir(mode=0o700)
        _, err = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                           "--camera-scratch-dir", str(self.scratch), success=False)
        self.assertEqual(err["code"], "INTEGRITY")
        self.assertTrue((self.dest / f"point-{p3}").exists())
        self.assertTrue((self.dest / f"receipt-{p3}.json").exists())
        stray_retiring.rmdir()

        # Crash State A: journal exists BEFORE rename (live point + receipt intact) -> recovery aborts retirement cleanly without deleting!
        pst1 = os.stat(self.dest / f"point-{p1}")
        rst1 = os.stat(self.dest / f"receipt-{p1}.json")
        r1_obj = json.loads((self.dest / f"receipt-{p1}.json").read_bytes())
        jpath = self.dest / ".c15-prune-journal.json"
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": r1_obj["manifest_sha256"],
            "point_ino": pst1.st_ino, "receipt_ino": rst1.st_ino, "phase": "retiring"
        }))
        jpath.chmod(0o600)
        rec_a, _ = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             "--camera-scratch-dir", str(self.scratch))
        self.assertEqual(rec_a["recovered_points"], [])
        self.assertFalse(jpath.exists())
        self.assertTrue((self.dest / f"point-{p1}").exists())
        self.assertTrue((self.dest / f"receipt-{p1}.json").exists())

        # Recovery refuses missing --camera-scratch-dir (SCRATCH_INSPECTION_REQUIRED) and illegal retiring-point-without-receipt state!
        _, err = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply", success=False)
        self.assertEqual(err["code"], "SCRATCH_INSPECTION_REQUIRED")

        # Illegal state: retiring-point-p1 + journal present, NEITHER receipt-p1.json NOR retiring-receipt-p1.json present!
        (self.dest / f"point-{p1}").rename(self.dest / f"retiring-point-{p1}")
        orig_r1 = (self.dest / f"receipt-{p1}.json").read_bytes()
        (self.dest / f"receipt-{p1}.json").unlink()
        jpath.write_bytes(framing.canonical_json({
            "version": 1, "run_id": p1, "manifest_sha256": r1_obj["manifest_sha256"],
            "point_ino": pst1.st_ino, "receipt_ino": rst1.st_ino, "phase": "retiring"
        }))
        jpath.chmod(0o600)
        _, err = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                           "--camera-scratch-dir", str(self.scratch), success=False)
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
            partial, err = self.call("prune", "--dest", str(self.dest), "--point", p1,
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

        rec_b, _ = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             "--camera-scratch-dir", str(self.scratch))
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
            partial2, err2 = self.call("prune", "--dest", str(self.dest), "--point", p2,
                                       "--apply", "--confirm-plan", plan2["plan_sha256"],
                                       "--camera-scratch-dir", str(self.scratch), success=False)
            self.assertEqual(err2["code"], "DISK_FULL")
            self.assertTrue(partial2["mutated"])
            self.assertGreater(partial2["reclaimed_bytes"], 0)
            self.assertGreaterEqual(partial2["failed_points"][0]["files_unlinked"], 1)

        status2, _ = self.call("status", "--dest", str(self.dest))
        self.assertEqual(status2["corrupt_points"], [])
        self.assertEqual(status2["retiring_points"], [p2])
        rec_c, _ = self.call("prune", "--dest", str(self.dest), "--recover-retiring", "--apply",
                             "--camera-scratch-dir", str(self.scratch))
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
        base = ["/usr/bin/python3", "-I", "-S", "-B", str(pyz)]
        dry = json.loads(subprocess.run(base + ["prune", "--dest", str(self.dest), "--point", p1],
                                        check=True, capture_output=True, text=True).stdout)
        done = json.loads(subprocess.run(
            base + ["prune", "--dest", str(self.dest), "--point", p1,
                    "--apply", "--confirm-plan", dry["plan_sha256"],
                    "--camera-scratch-dir", str(self.scratch)],
            check=True, capture_output=True, text=True,
        ).stdout)
        self.assertTrue(done["ok"])
        self.assertEqual([d["run_id"] for d in done["deleted_points"]], [p1])


if __name__ == "__main__":
    unittest.main()
