import contextlib
import errno
import fcntl
import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from raw_camera_backup import admission, cli, framing, receiver, restore_merge as merge
from raw_camera_backup import restore_stage as stage


class RestoreMergeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "source"
        self.dest = self.root / "dest"
        self.scratch = self.root / "scratch"
        self.target = self.root / "target"
        for p in (self.source, self.dest, self.scratch):
            p.mkdir(mode=0o700)
        self.target.mkdir(mode=0o755)
        self.target.chmod(0o755)
        self.paths = [
            "2024/01/02/cam-20240102030400.jpg",
            "2024/01/02/cam-20240102030401.jpg",
            "2024/01/03/cam-20240103050600.jpg",
        ]
        self.payloads = [b"frame-zero", b"frame-one!", b"frame-two-data"]
        for rel, data in zip(self.paths, self.payloads):
            f = self.source / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(data)

    def tearDown(self):
        self.tmp.cleanup()

    def backup_and_stage(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(["backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                           "--min-free-bytes", "0", "--min-free-inodes", "0"])
        self.assertEqual(rc, 0, err.getvalue())
        run_id = json.loads(out.getvalue())["receipt"]["run_id"]
        staged = stage.stage_restore(str(self.dest), str(self.scratch), min_free_bytes=0,
                                     min_free_inodes=0)
        return run_id, staged

    def preview(self, **kwargs):
        return merge.preview_merge(str(self.scratch), str(self.target), **kwargs)

    def apply(self, plan_sha, **kwargs):
        return merge.apply_merge(str(self.scratch), str(self.target), confirm_plan=plan_sha,
                                 min_free_bytes=0, min_free_inodes=0, **kwargs)

    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(stage.RestoreError) as cm:
            fn(*args, **kwargs)
        self.assertEqual(cm.exception.code, code)

    def tree_snapshot(self, root):
        return {str(p.relative_to(root)): receiver.object_key(os.lstat(p))
                for p in [root, *sorted(root.rglob("*"))]}

    def test_empty_target_preview_apply_and_invariants(self):
        run_id, _ = self.backup_and_stage()
        (self.dest / ".c13-backup.lock").unlink()
        dest_before = self.tree_snapshot(self.dest)
        target_before = self.tree_snapshot(self.target)
        scratch_before = self.tree_snapshot(self.scratch)

        full_preview = self.preview()
        short_preview = self.preview(summary_only=True)
        self.assertEqual(self.tree_snapshot(self.target), target_before)
        self.assertEqual(self.tree_snapshot(self.scratch), scratch_before)
        self.assertEqual(full_preview["plan_sha256"], short_preview["plan_sha256"])
        self.assertTrue(full_preview["can_apply"])
        self.assertIsNone(full_preview["journal_status"])
        self.assertEqual(full_preview["summary"]["to_add_count"], 3)
        self.assertEqual(full_preview["summary"]["conflict_count"], 0)
        self.assertNotIn("to_add", short_preview)

        applied = self.apply(full_preview["plan_sha256"])
        self.assertTrue(applied["ok"])
        self.assertFalse(applied["resumed"])
        self.assertFalse(applied["already_completed"])
        self.assertEqual(applied["copied_files"], 3)
        self.assertEqual(applied["overwritten_files"], 0)
        self.assertEqual(self.tree_snapshot(self.dest), dest_before)

        # Verify disjoint inodes, mtime_ns, nlink==1, and zero lock/temp files in target.
        self.assertEqual([p.name for p in self.target.iterdir()], ["2024"])
        for rel, data in zip(self.paths, self.payloads):
            t = self.target / rel
            s = self.scratch / f"point-{run_id}" / "frames" / rel
            d = self.dest / f"point-{run_id}" / "frames" / rel
            self.assertEqual(t.read_bytes(), data)
            self.assertEqual(t.stat().st_mtime_ns, s.stat().st_mtime_ns)
            self.assertEqual(t.stat().st_nlink, 1)
            self.assertNotEqual((t.stat().st_dev, t.stat().st_ino),
                                (s.stat().st_dev, s.stat().st_ino))
            self.assertNotEqual((t.stat().st_dev, t.stat().st_ino),
                                (d.stat().st_dev, d.stat().st_ino))
        self.assertFalse(any(p.name.startswith(".c14-") for p in self.target.rglob("*")))

        # Repeat after completion is idempotent with 0 writes.
        repeat = self.apply(full_preview["plan_sha256"])
        self.assertTrue(repeat["already_completed"])
        self.assertEqual(repeat["copied_files"], 0)
        after_preview = self.preview()
        self.assertEqual(after_preview["journal_status"], "completed")
        self.assertEqual(after_preview["journal_plan_sha256"], full_preview["plan_sha256"])

    def test_partial_target_identical_mtime_skew_and_zero_copy(self):
        run_id, _ = self.backup_and_stage()
        s0 = self.scratch / f"point-{run_id}" / "frames" / self.paths[0]
        s1 = self.scratch / f"point-{run_id}" / "frames" / self.paths[1]
        t0, t1 = self.target / self.paths[0], self.target / self.paths[1]
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(self.payloads[0])
        t0.chmod(0o644)
        os.utime(t0, ns=(s0.stat().st_mtime_ns, s0.stat().st_mtime_ns))
        t1.write_bytes(self.payloads[1])
        t1.chmod(0o644)
        os.utime(t1, ns=(1700000000000000000, 1700000000000000000))
        newer = self.target / "2024/01/04/cam-20240104090000.jpg"
        newer.parent.mkdir(parents=True, mode=0o755)
        newer.write_bytes(b"unrelated-newer")

        before_t0 = receiver.object_key(t0.stat())
        before_t1 = receiver.object_key(t1.stat())
        before_newer = receiver.object_key(newer.stat())
        before_target = self.tree_snapshot(self.target)

        p = self.preview()
        self.assertEqual(self.tree_snapshot(self.target), before_target)
        self.assertEqual(p["summary"]["exact_match_count"], 2)
        self.assertEqual(p["summary"]["identical_mtime_differs_count"], 1)
        self.assertEqual(p["summary"]["to_add_count"], 1)
        self.assertEqual(p["summary"]["conflict_count"], 0)
        self.assertNotEqual(s1.stat().st_mtime_ns, 1700000000000000000)

        res = self.apply(p["plan_sha256"])
        self.assertEqual(res["copied_files"], 1)
        self.assertEqual(res["skipped_exact_matches"], 2)
        self.assertEqual(receiver.object_key(t0.stat()), before_t0)
        self.assertEqual(receiver.object_key(t1.stat()), before_t1)
        self.assertEqual(receiver.object_key(newer.stat()), before_newer)
        self.assertEqual((self.target / self.paths[2]).read_bytes(), self.payloads[2])

        # Zero-copy merge from fresh scratch when all target files already match.
        scratch2 = self.root / "scratch2"
        scratch2.mkdir(mode=0o700)
        stage.stage_restore(str(self.dest), str(scratch2), min_free_bytes=0, min_free_inodes=0)
        p2 = merge.preview_merge(str(scratch2), str(self.target))
        self.assertEqual(p2["summary"]["to_add_count"], 0)
        self.assertEqual(p2["summary"]["exact_match_count"], 3)
        r2 = merge.apply_merge(str(scratch2), str(self.target), confirm_plan=p2["plan_sha256"],
                               min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(r2["copied_files"], 0)
        self.assertEqual(r2["skipped_exact_matches"], 3)

    def test_all_conflict_types_fail_closed_without_writes(self):
        self.backup_and_stage()
        # 1) size_mismatch on paths[0], 2) sha256_mismatch on paths[1], 3) dir type_mismatch on paths[2]
        t0, t1, t2 = (self.target / p for p in self.paths)
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(b"short")
        t1.write_bytes(b"X" * len(self.payloads[1]))
        t2.mkdir(parents=True, mode=0o755)
        for d in (t2.parent, t2):
            d.chmod(0o755)
        before = self.tree_snapshot(self.target)

        p = self.preview()
        self.assertFalse(p["can_apply"])
        self.assertEqual(p["summary"]["conflict_count"], 3)
        reasons = {c["path"]: c for c in p["conflicts"]}
        self.assertEqual(reasons[self.paths[0]]["reason"], "size_mismatch")
        self.assertIsNone(reasons[self.paths[0]]["target_sha256"])
        self.assertEqual(reasons[self.paths[1]]["reason"], "sha256_mismatch")
        self.assertIsNotNone(reasons[self.paths[1]]["target_sha256"])
        self.assertEqual(reasons[self.paths[2]]["reason"], "type_mismatch")
        self.error("MERGE_CONFLICTS", self.apply, p["plan_sha256"])
        self.assertEqual(self.tree_snapshot(self.target), before)

        # 4) parent_type_mismatch: regular file blocking a date directory
        t2.rmdir()
        t2.parent.rmdir()
        t2.parent.write_bytes(b"blocking file")
        p2 = self.preview()
        blocked = {c["path"]: c for c in p2["conflicts"]}[self.paths[2]]
        self.assertEqual(blocked["reason"], "parent_type_mismatch")
        self.assertEqual(blocked["blocked_ancestor"], "2024/01/03")
        self.error("MERGE_CONFLICTS", self.apply, p2["plan_sha256"])

    def test_confirmation_drift_and_scratch_tampering(self):
        run_id, _ = self.backup_and_stage()
        p = self.preview()
        self.error("CONFIRMATION_REQUIRED", self.apply, None)
        self.error("CONFIRMATION_REQUIRED", self.apply, "")
        self.error("INVALID_CONFIRMATION", self.apply, "not-a-sha")
        self.error("PLAN_MISMATCH", self.apply, "0" * 64)

        # Target drifts between preview and apply -> PLAN_MISMATCH, zero writes.
        t0 = self.target / self.paths[0]
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(self.payloads[0])
        self.error("PLAN_MISMATCH", self.apply, p["plan_sha256"])
        self.assertFalse((self.target / self.paths[1]).exists())

        # Scratch bitrot -> both preview and apply fail closed with INTEGRITY.
        sf = self.scratch / f"point-{run_id}" / "frames" / self.paths[1]
        mtime = sf.stat().st_mtime_ns
        sf.write_bytes(b"Z" * len(self.payloads[1]))
        os.utime(sf, ns=(mtime, mtime))
        self.error("INTEGRITY", self.preview)
        self.error("INTEGRITY", self.apply, p["plan_sha256"])

    def test_symlinks_fifos_permissions_mounts_overlaps_and_locks(self):
        self.backup_and_stage()
        p = self.preview()

        # Overlaps: scratch == target, target == dest, target inside dest, dest inside target,
        # and bind-mount aliases of dest subtrees / parents!
        self.error("SCRATCH_TARGET_OVERLAP", merge.preview_merge, str(self.scratch), str(self.scratch))
        self.error("TARGET_DEST_OVERLAP", merge.preview_merge, str(self.scratch), str(self.dest))
        inside_dest = self.dest / "subdir"
        inside_dest.mkdir(mode=0o700)
        self.error("TARGET_DEST_OVERLAP", merge.preview_merge, str(self.scratch), str(inside_dest))
        inside_dest.rmdir()

        # dest inside target AND bind-mount aliases of <dest>/point-x/frames and <dest> parent (M1)
        outside = tempfile.TemporaryDirectory()
        try:
            ext_scratch = Path(outside.name) / "ext_scratch"
            ext_scratch.mkdir(mode=0o700)
            stage.stage_restore(str(self.dest), str(ext_scratch), min_free_bytes=0, min_free_inodes=0)
            self.error("TARGET_DEST_OVERLAP", merge.preview_merge, str(ext_scratch), str(self.root))
            self.error("TARGET_DEST_OVERLAP", merge.apply_merge, str(ext_scratch), str(self.root),
                       confirm_plan=p["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
            dest_mm, dest_rel = admission.mount_relative_path(str(self.dest))
            real_mrp = admission.mount_relative_path
            for fake_rel in (dest_rel.rstrip("/") + "/point-x/frames", os.path.dirname(dest_rel)):
                def bind_alias(path_str, *, _rel=fake_rel, **kwargs):
                    if path_str == str(self.target):
                        return dest_mm, _rel
                    return real_mrp(path_str, **kwargs)
                with patch.object(admission, "mount_relative_path", side_effect=bind_alias):
                    self.error("TARGET_DEST_OVERLAP", merge.preview_merge, str(ext_scratch),
                               str(self.target))
                    self.error("TARGET_DEST_OVERLAP", merge.apply_merge, str(ext_scratch),
                               str(self.target), confirm_plan=p["plan_sha256"],
                               min_free_bytes=0, min_free_inodes=0)
        finally:
            outside.cleanup()

        # Defense-in-depth forbidden_key check inside _classify_target and _ensure_target_dirs
        d2024 = self.target / "2024"
        d2024.mkdir(mode=0o755)
        d2024.chmod(0o755)
        key2024 = (d2024.stat().st_dev, d2024.stat().st_ino)
        manifest = stage.verify_scratch_restore(str(self.scratch), check_hashes=False)["manifest"]
        with admission.DestinationGuard(str(self.target), lock=False, min_free_bytes=0,
                                        min_free_inodes=0, require_private_root=False) as tg:
            self.error("TARGET_DEST_OVERLAP", merge._classify_target, tg, manifest,
                       forbidden_key=key2024)
            self.error("TARGET_DEST_OVERLAP", merge._ensure_target_dirs, tg, self.paths[0],
                       set(), forbidden_key=key2024)
        d2024.rmdir()

        # Mistyped merge-apply --scratch <dest> must NOT create .c14-restore.lock inside <dest> (F1)
        self.error("SCRATCH_INCOMPLETE", merge.apply_merge, str(self.dest), str(self.target),
                   confirm_plan=p["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        self.assertFalse((self.dest / stage.RESTORE_LOCK_FILENAME).exists())

        # Unsafe target root permissions (0775)
        self.target.chmod(0o775)
        self.error("UNSAFE_TARGET", self.preview)
        self.error("UNSAFE_TARGET", self.apply, p["plan_sha256"])
        self.target.chmod(0o755)

        # Symlink at date dir
        (self.target / "2024").symlink_to(self.root)
        self.error("TARGET_INVALID_TYPE", self.preview)
        (self.target / "2024").unlink()

        # Real FIFO at date dir AND at leaf (must reject immediately without hanging!)
        os.mkfifo(self.target / "2024")
        self.error("TARGET_INVALID_TYPE", self.preview)
        (self.target / "2024").unlink()

        dd = self.target / "2024/01/02"
        dd.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", dd):
            d.chmod(0o755)
        fifo = self.target / self.paths[0]
        os.mkfifo(fifo)
        self.error("TARGET_INVALID_TYPE", self.preview)
        fifo.unlink()

        # Symlink at leaf
        sym = self.target / self.paths[0]
        sym.symlink_to(self.source / self.paths[0])
        self.error("TARGET_INVALID_TYPE", self.preview)
        sym.unlink()

        # Unsafe date dir permissions (0775)
        dd.chmod(0o775)
        self.error("UNSAFE_TARGET", self.preview)
        dd.chmod(0o755)

        # Nested mount under target
        with patch.object(merge, "check_no_nested_mounts",
                          side_effect=stage.RestoreError("TARGET_NESTED_MOUNT")):
            self.error("TARGET_NESTED_MOUNT", self.preview)
            self.error("TARGET_NESTED_MOUNT", self.apply, p["plan_sha256"])

        # Concurrent target directory flock -> TARGET_BUSY; scratch lock -> SCRATCH_BUSY
        tfd = os.open(str(self.target), receiver.DIR)
        try:
            fcntl.flock(tfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.error("TARGET_BUSY", self.apply, p["plan_sha256"])
        finally:
            os.close(tfd)

        lock_path = self.scratch / stage.RESTORE_LOCK_FILENAME
        with lock_path.open("r+b") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.error("SCRATCH_BUSY", self.apply, p["plan_sha256"])

        # Allocation cap & insufficient space preflight
        self.error("ALLOCATION_CAP", self.apply, p["plan_sha256"], max_allocated_bytes=1)
        self.error("INSUFFICIENT_SPACE", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=p["plan_sha256"], min_free_bytes=10**30, min_free_inodes=0)

    def test_rename_noreplace_race_never_overwrites(self):
        self.backup_and_stage()
        p = self.preview()
        real_rename = merge._rename_noreplace_at
        raced = []

        def inject_race(dir_fd, old_name, new_name, expected_obj_key):
            if not raced:
                raced.append(True)
                fd = os.open(new_name, receiver.CREATE, 0o600, dir_fd=dir_fd)
                try:
                    receiver._write_all(fd, b"concurrent-winner")
                finally:
                    os.close(fd)
            return real_rename(dir_fd, old_name, new_name, expected_obj_key)

        with patch.object(merge, "_rename_noreplace_at", side_effect=inject_race):
            self.error("MERGE_CONFLICT_RACE", self.apply, p["plan_sha256"])

        # Existing winner file is 100% untouched; our temp file was cleaned up!
        winner = self.target / self.paths[0]
        self.assertEqual(winner.read_bytes(), b"concurrent-winner")
        self.assertFalse(any(f.name.startswith(".c14-merge-tmp-")
                             for f in winner.parent.iterdir()))
        journal = json.loads((self.scratch / stage.MERGE_JOURNAL_FILENAME).read_bytes())
        self.assertEqual(journal["status"], "interrupted")
        self.assertEqual(journal["last_error"], "MERGE_CONFLICT_RACE")
        # Resuming while conflict remains fails closed with MERGE_CONFLICTS (never overwrites!)
        self.error("MERGE_CONFLICTS", self.apply, p["plan_sha256"])
        self.assertEqual(winner.read_bytes(), b"concurrent-winner")

    def test_enospc_interruption_crash_orphan_adoption_and_resume(self):
        self.backup_and_stage()
        p = self.preview()
        real_copy = merge._copy_one_file
        calls = 0

        def fail_on_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.ENOSPC, "no space left")
            return real_copy(*args, **kwargs)

        with patch.object(merge, "_copy_one_file", side_effect=fail_on_second):
            self.error("INSUFFICIENT_SPACE", self.apply, p["plan_sha256"])

        self.assertTrue((self.target / self.paths[0]).is_file())
        self.assertFalse((self.target / self.paths[1]).exists())
        jpath = self.scratch / stage.MERGE_JOURNAL_FILENAME
        journal = json.loads(jpath.read_bytes())
        self.assertEqual(journal["status"], "interrupted")
        self.assertEqual(journal["last_error"], "INSUFFICIENT_SPACE")
        self.assertEqual(journal["plan_states"], "000")
        self.assertEqual(journal["completed_mask"], "100")

        # Simulate hard crash:
        # 1) journal status back to "in_progress" with completed_mask="000" even though paths[0] landed!
        # 2) leftover orphan temp file for paths[1] (matching our exact merge_id!)
        # 3) leftover .c14-journal.tmp inside scratch
        # 4) unrelated foreign .tmp file in target dir that MUST NOT be deleted
        journal["status"] = "in_progress"
        journal["completed_mask"] = "000"
        jpath.write_bytes(framing.canonical_json(journal))
        jpath.chmod(0o600)
        jtmp = self.scratch / stage.JOURNAL_TMP_FILENAME
        jtmp.write_bytes(b"stale")
        jtmp.chmod(0o600)
        orphan = (self.target / self.paths[1]).parent / merge._temp_name(journal["merge_id"],
                                                                         self.paths[1])
        orphan.write_bytes(b"partial-temp")
        orphan.chmod(0o600)
        foreign = (self.target / self.paths[1]).parent / "unrelated.tmp"
        foreign.write_bytes(b"keep-me")

        # Wrong plan or different target refuses to resume!
        self.error("PLAN_MISMATCH", self.apply, "f" * 64)
        other_target = self.root / "other_target"
        other_target.mkdir(mode=0o755)
        other_target.chmod(0o755)
        self.error("TARGET_MISMATCH", merge.apply_merge, str(self.scratch), str(other_target),
                   confirm_plan=p["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

        # Pre-existing unproven temp file fails closed with TARGET_TEMP_CONFLICT and is NEVER deleted!
        self.error("TARGET_TEMP_CONFLICT", self.apply, p["plan_sha256"])
        self.assertEqual(orphan.read_bytes(), b"partial-temp")
        # Once operator removes the unproven stale temp file, resume adopts paths[0] and finishes!
        orphan.unlink()
        resumed = self.apply(p["plan_sha256"])
        self.assertTrue(resumed["resumed"])
        self.assertFalse(resumed["already_completed"])
        self.assertEqual(resumed["copied_files"], 2)
        self.assertFalse(jtmp.exists())
        self.assertTrue(foreign.is_file())
        for rel, data in zip(self.paths, self.payloads):
            self.assertEqual((self.target / rel).read_bytes(), data)

        # Tampering after completion causes repeat apply to fail closed with TARGET_DRIFT.
        (self.target / self.paths[0]).unlink()
        self.error("TARGET_DRIFT", self.apply, p["plan_sha256"])

    def test_target_tampering_during_interruption_and_journal_corruption(self):
        self.backup_and_stage()
        p = self.preview()
        real_copy = merge._copy_one_file
        calls = 0

        def stop_after_one(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.EIO, "io failure")
            return real_copy(*args, **kwargs)

        with patch.object(merge, "_copy_one_file", side_effect=stop_after_one):
            self.error("WRITE_FAILED", self.apply, p["plan_sha256"])

        # Tamper completed file 0 while interrupted -> TARGET_DRIFT on resume!
        t0 = self.target / self.paths[0]
        orig_mtime = t0.stat().st_mtime_ns
        t0.write_bytes(b"tampered!!")
        self.error("TARGET_DRIFT", self.apply, p["plan_sha256"])

        # Restore file 0 (bytes + mtime_ns), corrupt journal fields -> INTEGRITY!
        t0.write_bytes(self.payloads[0])
        os.utime(t0, ns=(orig_mtime, orig_mtime))
        jpath = self.scratch / stage.MERGE_JOURNAL_FILENAME
        original = json.loads(jpath.read_bytes())
        for bad in (
            {**original, "version": 2},
            {**original, "status": "unknown"},
            {**original, "merge_id": "bad"},
            {**original, "plan_sha256": "bad"},
            {**original, "scratch_identity": {}},
            {**original, "started_ns": -1},
            {**original, "last_error": 123},
            {**original, "completed_mask": "02"},
            {**original, "plan_states": "090"},
            {**original, "plan_states": "00"},
            {**original, "run_id": "a" * 32},
            {**original, "plan_states": "100", "completed_mask": "00"},
            {**original, "status": "completed", "completed_mask": "100"},
            {**original, "status": "completed", "completed_mask": "111", "last_error": "X"},
            {"only": "partial"},
        ):
            jpath.write_bytes(framing.canonical_json(bad))
            jpath.chmod(0o600)
            self.error("INTEGRITY", self.apply, p["plan_sha256"])

        # Malformed JSON / wrong-mode merge-journal.json surfaces INTEGRITY (not INVALID_JSON/INVALID_INPUT)
        jpath.write_bytes(b"{bad json")
        jpath.chmod(0o600)
        self.error("INTEGRITY", self.preview)
        self.error("INTEGRITY", self.apply, p["plan_sha256"])
        jpath.write_bytes(framing.canonical_json(original))
        jpath.chmod(0o600)

        # Wrong target with a symlink still fails fast with TARGET_MISMATCH before scanning target!
        bad_target = self.root / "bad_target"
        bad_target.mkdir(mode=0o755)
        bad_target.chmod(0o755)
        (bad_target / "2024").symlink_to(self.root)
        self.error("TARGET_MISMATCH", merge.apply_merge, str(self.scratch), str(bad_target),
                   confirm_plan=p["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

        # Unsafe .c14-journal.tmp mode -> INTEGRITY!
        jpath.write_bytes(framing.canonical_json(original))
        jpath.chmod(0o600)
        jtmp = self.scratch / stage.JOURNAL_TMP_FILENAME
        jtmp.write_bytes(b"x")
        jtmp.chmod(0o644)
        self.error("INTEGRITY", self.apply, p["plan_sha256"])
        jtmp.unlink()

        # Pre-existing unproven temp file (0644) refuses with TARGET_TEMP_CONFLICT and is NOT unlinked!
        orphan = (self.target / self.paths[1]).parent / merge._temp_name(original["merge_id"],
                                                                         self.paths[1])
        orphan.write_bytes(b"x")
        orphan.chmod(0o644)
        self.error("TARGET_TEMP_CONFLICT", self.apply, p["plan_sha256"])
        self.assertEqual(orphan.read_bytes(), b"x")
        orphan.unlink()

    def test_low_level_defensive_branches(self):
        self.backup_and_stage()
        p = self.preview()

        # _check_target_dir_stat non-dir & cross-dev
        f = self.root / "plain"
        f.write_bytes(b"x")
        self.error("TARGET_INVALID_TYPE", merge._check_target_dir_stat, f.stat(), f.stat().st_dev)
        self.error("TARGET_NESTED_MOUNT", merge._check_target_dir_stat, f.stat(), f.stat().st_dev + 1)

        # _classify_error preserves CliError("DEADLINE_EXCEEDED") (SIGALRM) in journal & exit code!
        self.assertEqual(merge._classify_error(cli.CliError("DEADLINE_EXCEEDED")),
                         "DEADLINE_EXCEEDED")
        self.assertEqual(merge._classify_error(OSError(errno.ELOOP, "loop")), "TARGET_INVALID_TYPE")
        self.assertEqual(merge._classify_error(OSError(errno.ENOTDIR, "notdir")),
                         "TARGET_INVALID_TYPE")
        self.assertEqual(merge._classify_error(admission.AdmissionError("DEADLINE_EXCEEDED")),
                         "DEADLINE_EXCEEDED")
        self.assertEqual(merge._classify_error(RuntimeError("boom")), "OPERATION_FAILED")

        # SIGALRM CliError("DEADLINE_EXCEEDED") during apply records DEADLINE_EXCEEDED in journal
        with patch.object(merge, "_copy_one_file",
                          side_effect=cli.CliError("DEADLINE_EXCEEDED")):
            self.error("DEADLINE_EXCEEDED", self.apply, p["plan_sha256"])
        jpath_sig = self.scratch / stage.MERGE_JOURNAL_FILENAME
        self.assertEqual(json.loads(jpath_sig.read_bytes())["last_error"], "DEADLINE_EXCEEDED")
        jpath_sig.unlink()

        # _open_target_entry ELOOP/ENOTDIR -> TARGET_INVALID_TYPE, ENOENT -> TARGET_CHANGED
        tfd = os.open(str(self.target), receiver.DIR)
        try:
            for err_no, code in ((errno.ELOOP, "TARGET_INVALID_TYPE"),
                                 (errno.ENOTDIR, "TARGET_INVALID_TYPE"),
                                 (errno.ENOENT, "TARGET_CHANGED")):
                with patch.object(merge.os, "open", side_effect=OSError(err_no, "race")):
                    self.error(code, merge._open_target_entry, "x", receiver.READ, tfd)
            with patch.object(merge.os, "open", side_effect=OSError(errno.EACCES, "denied")):
                with self.assertRaises(OSError):
                    merge._open_target_entry("x", receiver.READ, tfd)
        finally:
            os.close(tfd)

        # Scratch identity swap between verify and open -> DESTINATION_CHANGED (F2)
        real_vsr = merge.verify_scratch_restore
        def swapped_scratch(*args, **kwargs):
            res = real_vsr(*args, **kwargs)
            return {**res, "scratch_key": (0, 0, 0, 0)}
        with patch.object(merge, "verify_scratch_restore", side_effect=swapped_scratch):
            self.error("DESTINATION_CHANGED", self.preview)
            self.error("DESTINATION_CHANGED", self.apply, p["plan_sha256"])

        # _rename_noreplace_at missing renameat2 / generic errno / stat mismatch
        with patch.object(merge.ctypes, "CDLL", return_value=object()):
            self.error("PUBLICATION_FAILED", merge._rename_noreplace_at, 0, "a", "b", ())
        fake_libc = type("Fake", (), {"renameat2": lambda self, *a: -1})()
        with patch.object(merge.ctypes, "CDLL", return_value=fake_libc), \
                patch.object(merge.ctypes, "get_errno", return_value=errno.EIO):
            self.error("PUBLICATION_FAILED", merge._rename_noreplace_at, 0, "a", "b", ())

        # _hash_target_file growing file -> TARGET_CHANGED
        t0 = self.target / self.paths[0]
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(self.payloads[0])
        real_read = os.read
        def growing(fd, size):
            if os.readlink(f"/proc/self/fd/{fd}").startswith(str(self.target)):
                return b"x" * 100
            return real_read(fd, size)
        with patch.object(merge.os, "read", side_effect=growing):
            self.error("TARGET_CHANGED", self.preview)

        # Outer exception translation in preview_merge and apply_merge
        with patch.object(merge, "_classify_target", side_effect=OSError(errno.EIO, "io")):
            self.error("INVALID_INPUT", self.preview)
        with patch.object(merge, "_apply_locked", side_effect=OSError(errno.ENOSPC, "full")):
            self.error("INSUFFICIENT_SPACE", self.apply, p["plan_sha256"])
        with patch.object(merge, "_apply_locked", side_effect=ValueError("bad")):
            self.error("INVALID_INPUT", self.apply, p["plan_sha256"])
        with patch.object(merge, "_apply_locked", side_effect=admission.AdmissionError("QUOTA_ACTIVE")):
            self.error("QUOTA_ACTIVE", self.apply, p["plan_sha256"])

        # Mode check in _open_target_dir when mount id changes
        with admission.DestinationGuard(str(self.target), lock=False, min_free_bytes=0,
                                        min_free_inodes=0, require_private_root=False) as tg:
            with patch.object(admission, "fd_mount_id", return_value=-1):
                self.error("TARGET_NESTED_MOUNT", merge._open_target_dir, tg, "2024/01/02")
                self.error("TARGET_NESTED_MOUNT", merge._ensure_target_dirs, tg,
                           self.paths[0], set())

        # Cross-dev stat check in _classify_target
        real_stat = os.stat
        def fake_dev(path, *args, **kwargs):
            st = real_stat(path, *args, **kwargs)
            if path == "2024":
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev + 9, st.st_nlink,
                                       st.st_uid, st.st_gid, st.st_size, st.st_atime,
                                       st.st_mtime, st.st_ctime))
            return st
        with patch.object(merge.os, "stat", side_effect=fake_dev):
            self.error("TARGET_NESTED_MOUNT", self.preview)
        self.assertTrue(stat.S_ISDIR(self.target.stat().st_mode))

    def test_additional_defensive_paths(self):
        run_id, _ = self.backup_and_stage()
        p = self.preview()

        # _write_journal_atomic rejects unsafe .c14-journal.tmp directly
        sfd = os.open(str(self.scratch), receiver.DIR)
        try:
            jtmp = self.scratch / stage.JOURNAL_TMP_FILENAME
            jtmp.write_bytes(b"bad")
            jtmp.chmod(0o644)
            self.error("INTEGRITY", merge._write_journal_atomic, sfd,
                       os.fstat(sfd).st_dev, {})
            jtmp.unlink()
        finally:
            os.close(sfd)

        # _hash_target_file non-regular, cross-dev/mount, and short-read/changed
        t0 = self.target / self.paths[0]
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(self.payloads[0])
        sub = t0.parent / "adir"
        sub.mkdir(mode=0o755)
        dd_fd = os.open(str(t0.parent), receiver.DIR)
        try:
            with admission.DestinationGuard(str(self.target), lock=False, min_free_bytes=0,
                                            min_free_inodes=0, require_private_root=False) as tg:
                self.error("TARGET_INVALID_TYPE", merge._hash_target_file, dd_fd, "adir", 1,
                           tg.dest_key[0], tg._mount_id, tg)
                self.error("TARGET_NESTED_MOUNT", merge._hash_target_file, dd_fd, t0.name,
                           len(self.payloads[0]), tg.dest_key[0] + 1, tg._mount_id, tg)
                self.error("TARGET_CHANGED", merge._hash_target_file, dd_fd, t0.name,
                           len(self.payloads[0]) + 5, tg.dest_key[0], tg._mount_id, tg)
        finally:
            os.close(dd_fd)
        sub.rmdir()
        t0.unlink()

        # _TargetGuard cleans up if _check_target_dir_stat fails after DestinationGuard.__enter__
        with patch.object(merge, "_check_target_dir_stat",
                          side_effect=stage.RestoreError("UNSAFE_TARGET")):
            self.error("UNSAFE_TARGET", self.preview)

        # _rename_noreplace_at detects post-rename stat mismatch
        dd = self.target / "2024/01/02"
        tmp_f = dd / "tmp.bin"
        tmp_f.write_bytes(b"abc")
        tmp_f.chmod(0o600)
        dd_fd = os.open(str(dd), receiver.DIR)
        try:
            self.error("PUBLICATION_FAILED", merge._rename_noreplace_at, dd_fd,
                       "tmp.bin", "dest.bin", (0, 0, 0, 0, 0, 0, 0, 0))
        finally:
            os.close(dd_fd)
        (dd / "dest.bin").unlink()

        # _copy_one_file mid-write error closes tmp_fd and unlinks tmp_name cleanly
        real_write = receiver._write_all
        def fail_jpg_write(fd, data):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(".tmp") and ".c14-merge-tmp-" in os.readlink(f"/proc/self/fd/{fd}"):
                raise OSError(errno.EIO, "disk write error")
            return real_write(fd, data)
        with patch.object(receiver, "_write_all", side_effect=fail_jpg_write):
            self.error("WRITE_FAILED", self.apply, p["plan_sha256"])
        self.assertFalse(any(f.name.startswith(".c14-merge-tmp-") for f in dd.iterdir()))

        # Readback mismatch after rename fails closed with INTEGRITY and records interrupted journal
        with patch.object(merge, "_hash_target_file", return_value=("0" * 64, os.stat(self.target))):
            self.error("INTEGRITY", self.apply, p["plan_sha256"])

        # Journal write failure inside error handler does not mask primary error
        t0.unlink()
        jpath = self.scratch / stage.MERGE_JOURNAL_FILENAME
        jpath.unlink()
        real_wja = merge._write_journal_atomic
        calls = 0
        def fail_second_journal(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.ENOSPC, "scratch full")
            return real_wja(*args)
        with patch.object(merge, "_write_journal_atomic", side_effect=fail_second_journal), \
                patch.object(merge, "_copy_one_file", side_effect=OSError(errno.EIO, "io")):
            self.error("WRITE_FAILED", self.apply, p["plan_sha256"])

        # _classify_target rejects mount change on subdir and dev mismatch on leaf
        t0.write_bytes(self.payloads[0])
        real_mid = admission.fd_mount_id
        def bad_subdir_mid(fd):
            if os.readlink(f"/proc/self/fd/{fd}").endswith("/2024"):
                return -1
            return real_mid(fd)
        with patch.object(admission, "fd_mount_id", side_effect=bad_subdir_mid):
            self.error("TARGET_NESTED_MOUNT", self.preview)
        real_stat = os.stat
        def bad_leaf_dev(path, *args, **kwargs):
            st = real_stat(path, *args, **kwargs)
            if path == t0.name:
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev + 9, st.st_nlink,
                                       st.st_uid, st.st_gid, st.st_size, st.st_atime,
                                       st.st_mtime, st.st_ctime))
            return st
        with patch.object(merge.os, "stat", side_effect=bad_leaf_dev):
            self.error("TARGET_NESTED_MOUNT", self.preview)

        # Clean up extra files & verify _copy_one_file handles growing scratch file
        t0.unlink()
        jpath.unlink()
        p_clean = self.preview()
        real_read = os.read
        real_copy = merge._copy_one_file
        def copy_with_grow(*args, **kwargs):
            def grow_scratch(fd, size):
                if str(self.scratch) in os.readlink(f"/proc/self/fd/{fd}") and os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg"):
                    return b"x" * 100
                return real_read(fd, size)
            with patch.object(merge.os, "read", side_effect=grow_scratch):
                return real_copy(*args, **kwargs)
        with patch.object(merge, "_copy_one_file", side_effect=copy_with_grow):
            self.error("INTEGRITY", self.apply, p_clean["plan_sha256"])
        self.assertEqual(run_id, p_clean["run_id"])


if __name__ == "__main__":
    unittest.main()
