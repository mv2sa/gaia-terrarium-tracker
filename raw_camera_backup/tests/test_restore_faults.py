"""Focused fault-safety regression tests for BW-C14 lock, plan-rebinding, durability, and scale."""

import contextlib
import errno
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from raw_camera_backup import admission, cli, framing, restore_merge as merge, restore_stage as stage


class RestoreFaultTests(unittest.TestCase):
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

    def backup(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(["backup", "--source-dir", str(self.source), "--dest", str(self.dest),
                           "--min-free-bytes", "0", "--min-free-inodes", "0"])
        self.assertEqual(rc, 0, err.getvalue())
        return json.loads(out.getvalue())["receipt"]["run_id"]

    def stage_backup(self):
        self.backup()
        return stage.stage_restore(str(self.dest), str(self.scratch), min_free_bytes=0,
                                   min_free_inodes=0)

    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(stage.RestoreError) as cm:
            fn(*args, **kwargs)
        self.assertEqual(cm.exception.code, code)

    def test_lock_mount_id_and_nested_mount_checked_before_truncate(self):
        # 1) Nested mount in scratch during restore-stage refuses BEFORE creating/truncating lock.
        self.backup()
        lock = self.scratch / stage.RESTORE_LOCK_FILENAME
        lock.write_bytes(b"sentinel-outside-file")
        lock.chmod(0o600)
        actual = stage.check_no_nested_mounts
        def reject_scratch(path, mount_id, **kwargs):
            if path == str(self.scratch):
                raise stage.RestoreError(kwargs["error_code"])
            return actual(path, mount_id, **kwargs)
        with patch.object(stage, "check_no_nested_mounts", side_effect=reject_scratch):
            self.error("SCRATCH_NESTED_MOUNT", stage.stage_restore, str(self.dest),
                       str(self.scratch), min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(lock.read_bytes(), b"sentinel-outside-file")

        # 2) Bind-mounted regular file at .c14-restore.lock (different mount ID) refuses UNSAFE_LOCK
        # without truncating or modifying its bytes!
        real_mid = admission.fd_mount_id
        def bind_lock_mid(fd):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(stage.RESTORE_LOCK_FILENAME):
                return real_mid(fd) + 999
            return real_mid(fd)
        with patch.object(admission, "fd_mount_id", side_effect=bind_lock_mid):
            self.error("UNSAFE_LOCK", stage.stage_restore, str(self.dest), str(self.scratch),
                       min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(lock.read_bytes(), b"sentinel-outside-file")

        # 3) Same protection in apply_merge (both pre-lock nested mount & lock fd mount ID)
        lock.unlink()
        stage.stage_restore(str(self.dest), str(self.scratch), min_free_bytes=0, min_free_inodes=0)
        preview = merge.preview_merge(str(self.scratch), str(self.target))
        lock.write_bytes(b"sentinel-apply-lock")
        lock.chmod(0o600)
        with patch.object(merge, "check_no_nested_mounts", side_effect=reject_scratch):
            self.error("SCRATCH_NESTED_MOUNT", merge.apply_merge, str(self.scratch),
                       str(self.target), confirm_plan=preview["plan_sha256"],
                       min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(lock.read_bytes(), b"sentinel-apply-lock")
        with patch.object(admission, "fd_mount_id", side_effect=bind_lock_mid):
            self.error("UNSAFE_LOCK", merge.apply_merge, str(self.scratch), str(self.target),
                       confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(lock.read_bytes(), b"sentinel-apply-lock")

    def test_resume_rehashes_canonical_plan_against_live_target_and_states(self):
        self.stage_backup()
        preview = merge.preview_merge(str(self.scratch), str(self.target))
        real_copy = merge._copy_one_file
        calls = 0
        def fail_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.EIO, "stop")
            return real_copy(*args, **kwargs)
        with patch.object(merge, "_copy_one_file", side_effect=fail_second):
            self.error("WRITE_FAILED", merge.apply_merge, str(self.scratch), str(self.target),
                       confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

        jpath = self.scratch / stage.MERGE_JOURNAL_FILENAME
        original = json.loads(jpath.read_bytes())

        # Attack 1: schema-valid journal edit redirects target_identity to another target dir
        # while retaining the original plan_sha256 confirmation -> fails closed with INTEGRITY!
        other = self.root / "redirected_target"
        other.mkdir(mode=0o755)
        other.chmod(0o755)
        ofd = os.open(str(other), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            other_id = merge._root_identity(str(other), ofd)
        finally:
            os.close(ofd)
        redirected = {**original, "target_identity": other_id}
        jpath.write_bytes(framing.canonical_json(redirected))
        jpath.chmod(0o600)
        self.error("INTEGRITY", merge.apply_merge, str(self.scratch), str(other),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(list(other.iterdir()), [])

        # Attack 2: schema-valid journal edit changes plan_states (flipping file 2 from to_add to
        # exact_match) while retaining original plan_sha256 -> fails closed with INTEGRITY!
        mutated_plan = {**original, "plan_states": "001", "completed_mask": "10"}
        jpath.write_bytes(framing.canonical_json(mutated_plan))
        jpath.chmod(0o600)
        self.error("INTEGRITY", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

    def test_adopted_and_checkpointed_additions_enforce_metadata_inodes_and_fsync(self):
        self.stage_backup()
        # Pre-seed paths[2] as an exact match (0644, skewed mtime) so we also prove pre-existing
        # planned_exact_matches remain allowed while planned_to_add enforce strict merged invariants!
        t2 = self.target / self.paths[2]
        t2.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t2.parent):
            d.chmod(0o755)
        t2.write_bytes(self.payloads[2])
        t2.chmod(0o644)
        os.utime(t2, ns=(1700000000000000000, 1700000000000000000))

        preview = merge.preview_merge(str(self.scratch), str(self.target))
        self.assertEqual(preview["summary"]["to_add_count"], 2)
        self.assertEqual(preview["summary"]["exact_match_count"], 1)

        real_copy = merge._copy_one_file
        calls = 0
        def fail_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.EIO, "crash")
            return real_copy(*args, **kwargs)
        with patch.object(merge, "_copy_one_file", side_effect=fail_second):
            self.error("WRITE_FAILED", merge.apply_merge, str(self.scratch), str(self.target),
                       confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

        t0 = self.target / self.paths[0]
        good_mtime = t0.stat().st_mtime_ns
        jpath = self.scratch / stage.MERGE_JOURNAL_FILENAME
        journal = json.loads(jpath.read_bytes())
        self.assertEqual(journal["plan_states"], "002")
        self.assertEqual(journal["completed_mask"], "10")

        # 1) Checkpointed planned_to_add with altered mtime or shared hardlink -> TARGET_DRIFT!
        os.utime(t0, ns=(good_mtime + 1000, good_mtime + 1000))
        self.error("TARGET_DRIFT", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        os.utime(t0, ns=(good_mtime, good_mtime))

        extra_link = self.root / "shared_link"
        os.link(t0, extra_link)
        self.error("TARGET_DRIFT", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        extra_link.unlink()

        # 2) Uncheckpointed adoption (completed_mask="00" while t0 landed): wrong mode / mtime /
        # nlink refuses adoption with MERGE_CONFLICTS!
        journal["status"] = "in_progress"
        journal["completed_mask"] = "00"
        jpath.write_bytes(framing.canonical_json(journal))
        jpath.chmod(0o600)

        t0.chmod(0o644)
        self.error("MERGE_CONFLICTS", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        t0.chmod(0o600)

        os.utime(t0, ns=(good_mtime + 500, good_mtime + 500))
        self.error("MERGE_CONFLICTS", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        os.utime(t0, ns=(good_mtime, good_mtime))

        # 3) Valid uncheckpointed adoption MUST fsync the adopted file AND parent dir chain before
        # checkpointing!
        synced = []
        real_fsync = os.fsync
        def spy_fsync(fd):
            synced.append(os.readlink(f"/proc/self/fd/{fd}"))
            return real_fsync(fd)
        with patch.object(merge.os, "fsync", side_effect=spy_fsync):
            resumed = merge.apply_merge(str(self.scratch), str(self.target),
                                        confirm_plan=preview["plan_sha256"],
                                        min_free_bytes=0, min_free_inodes=0)
        self.assertTrue(resumed["resumed"])
        self.assertEqual(resumed["copied_files"], 1)
        self.assertIn(str(t0), synced)
        self.assertIn(str(t0.parent), synced)
        self.assertIn(str(self.target), synced)

        # 4) After completion, altering mtime on a merged file fails repeat apply with TARGET_DRIFT,
        # while deleting a planned_exact_match also fails with TARGET_DRIFT!
        os.utime(t0, ns=(good_mtime + 100, good_mtime + 100))
        self.error("TARGET_DRIFT", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        os.utime(t0, ns=(good_mtime, good_mtime))
        self.assertTrue(merge.apply_merge(str(self.scratch), str(self.target),
                                          confirm_plan=preview["plan_sha256"],
                                          min_free_bytes=0, min_free_inodes=0)["already_completed"])
        t2.unlink()
        self.error("TARGET_DRIFT", merge.apply_merge, str(self.scratch), str(self.target),
                   confirm_plan=preview["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

    def test_journal_bounded_size_at_35k_frames_and_write_bound_enforced(self):
        # 1) A 35,000-frame journal using compact plan_states + completed_mask stays tiny (~71 KiB)
        # vs the 16 MiB cap and round-trips cleanly through _write_journal_atomic / _read_journal.
        self.stage_backup()
        sfd = os.open(str(self.scratch), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            sid = merge._root_identity(str(self.scratch), sfd)
            huge_journal = {
                "version": 1, "merge_id": "a" * 32, "status": "completed",
                "run_id": "b" * 32, "restore_id": "c" * 32,
                "manifest_sha256": "d" * 64, "plan_sha256": "e" * 64,
                "scratch_identity": sid, "target_identity": sid,
                "plan_states": "0" * 35000, "completed_mask": "1" * 35000,
                "last_error": None, "started_ns": 1, "updated_ns": 2,
            }
            encoded = framing.canonical_json(huge_journal)
            self.assertLess(len(encoded), 100_000)
            merge._write_journal_atomic(sfd, os.fstat(sfd).st_dev, huge_journal)
            read_back = merge._read_journal(sfd)
            self.assertEqual(len(read_back["plan_states"]), 35000)

            # 2) _write_journal_atomic enforces DEFAULT_MAX_METADATA_JSON before writing!
            with patch.object(framing, "DEFAULT_MAX_METADATA_JSON", 128):
                self.error("JOURNAL_SIZE_LIMIT", merge._write_journal_atomic, sfd,
                           os.fstat(sfd).st_dev, huge_journal)
        finally:
            os.close(sfd)

    def test_forged_merge_id_cannot_unlink_unproven_temp_and_ancestry_fsync_precedes_checkpoint(self):
        # 1) Pre-create target/2024/01/02 (simulating prior crash between mkdir and parent fsync).
        # Verify full ancestor chain (2024/01/02 -> 2024/01 -> 2024 -> target) is fsynced
        # strictly BEFORE _write_journal_atomic advances completed_mask!
        self.stage_backup()
        dd = self.target / "2024/01/02"
        dd.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", dd):
            d.chmod(0o755)
        preview = merge.preview_merge(str(self.scratch), str(self.target))
        events = []
        real_fsync = os.fsync
        real_wja = merge._write_journal_atomic
        def spy_fsync(fd):
            events.append(("fsync", os.readlink(f"/proc/self/fd/{fd}")))
            return real_fsync(fd)
        def spy_wja(sfd, sdev, journal):
            events.append(("checkpoint", journal["status"], journal["completed_mask"]))
            return real_wja(sfd, sdev, journal)
        with patch.object(merge.os, "fsync", side_effect=spy_fsync), \
                patch.object(merge, "_write_journal_atomic", side_effect=spy_wja):
            res = merge.apply_merge(str(self.scratch), str(self.target),
                                    confirm_plan=preview["plan_sha256"],
                                    min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(res["copied_files"], 3)
        first_done_idx = next(i for i, e in enumerate(events)
                              if e[0] == "checkpoint" and e[2] == "100")
        synced_before = {e[1] for e in events[:first_done_idx] if e[0] == "fsync"}
        for ancestor in (dd, self.target / "2024/01", self.target / "2024", self.target):
            self.assertIn(str(ancestor), synced_before)

        # 2) Forged merge_id in merge-journal.json targeting a pre-existing 0600 temp file in target
        # must refuse with TARGET_TEMP_CONFLICT and leave that unproven file 100% untouched!
        scratch2 = self.root / "scratch_forged"
        target2 = self.root / "target_forged"
        scratch2.mkdir(mode=0o700)
        target2.mkdir(mode=0o755)
        target2.chmod(0o755)
        stage.stage_restore(str(self.dest), str(scratch2), min_free_bytes=0, min_free_inodes=0)
        p2 = merge.preview_merge(str(scratch2), str(target2))
        real_copy = merge._copy_one_file
        calls = 0
        def stop_on_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.EIO, "stop")
            return real_copy(*args, **kwargs)
        with patch.object(merge, "_copy_one_file", side_effect=stop_on_second):
            self.error("WRITE_FAILED", merge.apply_merge, str(scratch2), str(target2),
                       confirm_plan=p2["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        jpath = scratch2 / stage.MERGE_JOURNAL_FILENAME
        journal = json.loads(jpath.read_bytes())
        forged_id = "f" * 32
        journal["merge_id"] = forged_id
        jpath.write_bytes(framing.canonical_json(journal))
        jpath.chmod(0o600)
        victim = (target2 / self.paths[1]).parent / merge._temp_name(forged_id, self.paths[1])
        victim.write_bytes(b"unproven-victim-bytes")
        victim.chmod(0o600)
        self.error("TARGET_TEMP_CONFLICT", merge.apply_merge, str(scratch2), str(target2),
                   confirm_plan=p2["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        self.assertEqual(victim.read_bytes(), b"unproven-victim-bytes")

    def test_pure_branch_edge_guards(self):
        # Cover remaining defensive branch exits in restore_stage, restore_merge, and cli.
        self.stage_backup()
        p = merge.preview_merge(str(self.scratch), str(self.target))

        # Different block device (mount major:minor mismatch) cleanly passes _check_not_source_dest
        real_mrp = admission.mount_relative_path
        def other_dev_mrp(path_str, **kwargs):
            if path_str == str(self.target):
                return "999:999", "/other"
            return real_mrp(path_str, **kwargs)
        with patch.object(admission, "mount_relative_path", side_effect=other_dev_mrp):
            self.assertTrue(merge.preview_merge(str(self.scratch), str(self.target))["ok"])

        # _open_verified_subdir inode swap -> TARGET_CHANGED
        (self.target / "2024").mkdir(mode=0o755)
        (self.target / "2024").chmod(0o755)
        tfd = os.open(str(self.target), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            self.error("TARGET_CHANGED", merge._open_verified_subdir, tfd, "2024",
                       os.fstat(tfd).st_dev, admission.fd_mount_id(tfd), expected_key=(0, 0))
        finally:
            os.close(tfd)
        (self.target / "2024").rmdir()

        # _classify_target leaf inode swap between lstat and hash -> TARGET_CHANGED
        t0 = self.target / self.paths[0]
        t0.parent.mkdir(parents=True, mode=0o755)
        for d in (self.target / "2024", self.target / "2024/01", t0.parent):
            d.chmod(0o755)
        t0.write_bytes(self.payloads[0])
        fake_st = os.stat_result((t0.stat().st_mode, 0, t0.stat().st_dev, 1, t0.stat().st_uid,
                                  t0.stat().st_gid, len(self.payloads[0]), 0, 0, 0))
        with patch.object(merge, "_hash_target_file", return_value=("0" * 64, fake_st)):
            self.error("TARGET_CHANGED", merge.preview_merge, str(self.scratch), str(self.target))
        t0.unlink()

        # _reconstruct_plan_from_journal wrong plan_states length -> INTEGRITY
        verified = stage.verify_scratch_restore(str(self.scratch), check_hashes=False)
        self.error("INTEGRITY", merge._reconstruct_plan_from_journal, verified, {}, {},
                   {"plan_states": "0", "plan_sha256": "0" * 64})

        # _scratch_inode_key rejects nlink != 1 and mount mismatch
        item0 = verified["manifest"]["files"][0]
        pf = self.scratch / verified["point_name"] / "frames"
        pfd = os.open(str(pf), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        smid0 = admission.fd_mount_id(pfd)
        real_mid0 = admission.fd_mount_id
        def bad_jpg_mid(fd):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg"):
                return -1
            return real_mid0(fd)
        try:
            with patch.object(admission, "fd_mount_id", side_effect=bad_jpg_mid):
                self.error("INTEGRITY", merge._scratch_inode_key, pfd, smid0, item0)
        finally:
            os.close(pfd)

        # _verify_merged_target_file maps TARGET_CHANGED -> failure_code
        with admission.DestinationGuard(str(self.target), lock=False, min_free_bytes=0,
                                        min_free_inodes=0, require_private_root=False) as tg:
            pfd = os.open(str(pf), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                with patch.object(merge, "_hash_target_file",
                                  side_effect=stage.RestoreError("TARGET_CHANGED")):
                    self.error("TARGET_DRIFT", merge._verify_merged_target_file, tg, pfd,
                               admission.fd_mount_id(pfd), item0, failure_code="TARGET_DRIFT")
            finally:
                os.close(pfd)

        # _copy_one_file defensive branches: scratch mount mismatch, tmp mount mismatch, short read
        with admission.DestinationGuard(str(self.target), lock=False, min_free_bytes=0,
                                        min_free_inodes=0, require_private_root=False) as tg:
            pfd = os.open(str(pf), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            smid = admission.fd_mount_id(pfd)
            try:
                real_mid = admission.fd_mount_id
                def bad_src_mid(fd):
                    if str(self.scratch) in os.readlink(f"/proc/self/fd/{fd}") and os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg"):
                        return -1
                    return real_mid(fd)
                with patch.object(admission, "fd_mount_id", side_effect=bad_src_mid):
                    self.error("INTEGRITY", merge._copy_one_file, pfd, smid, tg, item0, "a" * 32)
                def bad_tmp_mid(fd):
                    if ".c14-merge-tmp-" in os.readlink(f"/proc/self/fd/{fd}"):
                        return -1
                    return real_mid(fd)
                with patch.object(admission, "fd_mount_id", side_effect=bad_tmp_mid):
                    self.error("TARGET_NESTED_MOUNT", merge._copy_one_file, pfd, smid, tg,
                               item0, "b" * 32)
                real_read = os.read
                def short_src_read(fd, size):
                    if str(self.scratch) in os.readlink(f"/proc/self/fd/{fd}") and os.readlink(f"/proc/self/fd/{fd}").endswith(".jpg"):
                        return b""
                    return real_read(fd, size)
                with patch.object(merge.os, "read", side_effect=short_src_read):
                    self.error("INTEGRITY", merge._copy_one_file, pfd, smid, tg, item0, "c" * 32)
            finally:
                os.close(pfd)

        # Missing planned_exact_match during interrupted resume -> TARGET_DRIFT
        scratch3 = self.root / "scratch3"
        target3 = self.root / "target3"
        scratch3.mkdir(mode=0o700)
        target3.mkdir(mode=0o755)
        target3.chmod(0o755)
        stage.stage_restore(str(self.dest), str(scratch3), min_free_bytes=0, min_free_inodes=0)
        t3_0 = target3 / self.paths[0]
        t3_0.parent.mkdir(parents=True, mode=0o755)
        for d in (target3 / "2024", target3 / "2024/01", t3_0.parent):
            d.chmod(0o755)
        t3_0.write_bytes(self.payloads[0])
        p3 = merge.preview_merge(str(scratch3), str(target3))
        with patch.object(merge, "_copy_one_file", side_effect=OSError(errno.EIO, "io")):
            self.error("WRITE_FAILED", merge.apply_merge, str(scratch3), str(target3),
                       confirm_plan=p3["plan_sha256"], min_free_bytes=0, min_free_inodes=0)
        t3_0.unlink()
        self.error("TARGET_DRIFT", merge.apply_merge, str(scratch3), str(target3),
                   confirm_plan=p3["plan_sha256"], min_free_bytes=0, min_free_inodes=0)

        # restore_stage defensive branches: inode ancestor overlap + under-lock SCRATCH_NOT_EMPTY +
        # src/dst mount mismatch
        real_stat = os.stat
        same_st = self.dest.stat()
        def same_ino_stat(path, *args, **kwargs):
            if path == str(self.scratch):
                return same_st
            return real_stat(path, *args, **kwargs)
        with patch.object(stage.os, "stat", side_effect=same_ino_stat):
            self.error("ROOT_OVERLAP", stage.check_no_overlap, str(self.dest), str(self.scratch))
        scratch4 = self.root / "scratch4"
        scratch4.mkdir(mode=0o700)
        real_listdir = os.listdir
        ld_calls = 0
        def race_nonempty(fd):
            nonlocal ld_calls
            if os.readlink(f"/proc/self/fd/{fd}") == str(scratch4):
                ld_calls += 1
                if ld_calls == 2:
                    return ["raced-file"]
            return real_listdir(fd)
        with patch.object(stage.os, "listdir", side_effect=race_nonempty):
            self.error("SCRATCH_NOT_EMPTY", stage.stage_restore, str(self.dest), str(scratch4),
                       min_free_bytes=0, min_free_inodes=0)
        self.assertTrue(p["ok"])

        # cli defensive branches: non-main-thread _with_wall_timeout + _check_no_overlap non-dir
        import threading
        box = []
        t = threading.Thread(target=lambda: box.append(cli._with_wall_timeout(5, lambda: "ok")))
        t.start()
        t.join()
        self.assertEqual(box, ["ok"])
        with self.assertRaises(cli.CliError):
            cli._check_no_overlap(str(self.root / "nonexistent"), str(self.dest))


if __name__ == "__main__":
    unittest.main()
