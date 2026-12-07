# BW-C14: Checksummed raw camera media scratch restore and explicit non-destructive merge

## Authority, scope, and preserved holds

Following merge of `BW-C13` (`raw_camera_backup/` incremental raw-camera backup CLI, PR #1182),
`BW-C14` delivers checksummed scratch restoration (`C14-a`) and plan-bound, non-destructive merge
with crash/conflict fault safety (`C14-b`) inside the same repository-owned, pure-stdlib Python CLI
(`raw_camera_backup/`, `/usr/bin/python3 -I -S -B`).

- **Preserved C12/C13 history and contracts:** Both prior representative C12 Restic attempts remain
  recorded as `INCOMPLETE`, `lib/backup-engine-restic*.js` and
  `tools/blue-whale/bw-c20-synthetic-evaluation/c12-preparation.js` remain unchanged, and
  `package.json` remains untouched (preserving frozen `BW-C20-BABYLON-SOURCE-01` pins).
- **Explicit exclusions and operational holds:** This deliverable is source code, tests, and
  documentation only. It does **not** perform live merges into active production camera folders,
  provision or edit SSH keys/`authorized_keys`, enable scheduling (`BW-C10`), add backup UI routes
  (`BW-C11` / `BW-C17`), prune or delete backup points (`BW-C15`), or deploy/restart the
  application container.

## Architecture and module layout

`BW-C14` adds two focused stdlib-only modules bundled alongside `BW-C13` in `raw_camera_backup.pyz`:

| Module | Responsibility |
| --- | --- |
| `restore_stage.py` | Read-only C12/C13 verified point selection, pairwise root-overlap and nested-mount refusal, isolated `0700` scratch locking (`.c14-restore.lock`), streaming disjoint `nlink == 1` copy preserving exact bytes and `mtime_ns`, independent full SHA-256 readback (`receiver.verify_point`), atomic `renameat2(RENAME_NOREPLACE)` scratch publication, and read-only `verify_scratch_restore()`. |
| `restore_merge.py` | Target permission/ownership/symlink/FIFO/device/mount guards, `source_dest_key` backup-repo non-overlap guard, zero-mutation dry-run target classification (`exact_matches`, `to_add`, `conflicts`) with canonical `plan_sha256`, directory-fd `flock` target serialization, atomic `merge-journal.json`, `O_CREAT \| O_EXCL` + `renameat2(RENAME_NOREPLACE)` + readback-verified per-file merge, and fail-closed crash/restart resume. |
| `cli.py` | Exposes `restore-stage`, `restore-verify`, `merge-preview`, and `merge-apply` subcommands with wall-clock timeouts and registers both new modules in `MODULES` for deterministic `bundle` zipapp creation. |

## Isolated `0700` scratch layout (`C14-a`)

Each `--scratch` directory is a dedicated, caller-owned `0700` workspace that must be empty before
`restore-stage` runs (`SCRATCH_NOT_EMPTY` otherwise). `--dest` is opened strictly read-only without
creating `.c13-backup.lock`, so read-only mounted backup media can be restored without mutating any
backup point (`object_key`, `nlink`, `ctime_ns`, `mtime_ns`, and bytes stay identical).

```text
<scratch>/                          # 0700 caller-owned, empty prior to restore-stage
  .c14-restore.lock                 # 0600 non-blocking flock held during stage & merge-apply
  point-<32hex>/                    # 0700 published via renameat2(RENAME_NOREPLACE)
    frames/YYYY/MM/DD/<frame>.jpg   # 0600 nlink == 1 disjoint inode, original bytes + mtime_ns
    expected.json                   # 0600 byte-identical to verified backup point expected.json
  restore-receipt.json              # 0600 canonical receipt binding run_id, restore_id,
                                    #   manifest_sha256, source_status, path-free backup ancestry/mount
  merge-journal.json                # 0600 atomic merge checkpoint created only during merge-apply
```

- **C12 and C13 point continuity:** `restore-stage` accepts verified `VERIFIED_AS_FOUND`,
  `VERIFIED_INCREMENTAL_POINT`, and `VERIFIED_RAW_CAMERA_POINT` points. Omitting `--point` selects
  the latest verified point and fails closed (`INTEGRITY`) if any point in `--dest` is corrupt or
  incomplete; passing `--point <run_id>` rejects if that point is corrupt/incomplete while allowing
  recovery of a specific intact verified point.
- **Disjoint `nlink == 1` and full readback proof:** Even when the source backup point shares
  hardlinked inodes (`st_nlink >= 2`) with earlier incremental points, every staged frame is copied
  onto a fresh `nlink == 1` inode disjoint from both `--dest` and all sibling scratch frames, then
  independently scrubbed by `receiver.verify_point(..., check_hashes=True)` before atomic receipt
  publication.
- **Fail-closed incomplete scratch:** Any crash or failure before final receipt publication leaves
  no `restore-receipt.json`. `restore-verify`, `merge-preview`, and `merge-apply` refuse with
  `SCRATCH_INCOMPLETE`, and retrying `restore-stage` on the dirty directory refuses with
  `SCRATCH_NOT_EMPTY` rather than auto-deleting unknown residue.

## Dry-run merge preview and canonical `plan_sha256` (`C14-a`)

`merge-preview` performs **zero mutations** to `--scratch` and `--target` (no lockfiles, no
directory or mtime writes). Before scanning `--target`, it re-verifies `--scratch` with full
SHA-256 readback and `nlink == 1` checks, rejects overlapping roots (`SCRATCH_TARGET_OVERLAP`,
`TARGET_DEST_OVERLAP`), rejects nested mounts (`TARGET_NESTED_MOUNT`), and validates `--target`
ownership (`st_uid == geteuid()`) and permissions (`not (mode & 0o022)`, accepting `0700`/`0750`/
`0755` camera media directories while rejecting `0775`/`0777`).

Every staged frame is classified deterministically:

- **`exact_matches`:** Regular file at the exact target path with matching byte size and SHA-256.
  Reports `mtime_matches` (`true`/`false`) for transparency (`BW-C01 §4.5`); existing identical
  files are skipped and never overwritten or metadata-mutated during apply.
- **`to_add`:** Path is absent in `--target` and all existing ancestor segments are safe
  directories. Unrelated newer frames already present in `--target` are ignored and left untouched.
- **`conflicts`:** Same path already exists with incompatible content or non-unsafe type:
  - `size_mismatch` (regular file with different size; `target_sha256: null` without reading
    unbounded mismatched data),
  - `sha256_mismatch` (regular file with same size and differing bytes; `target_sha256` reported),
  - `type_mismatch` (regular directory sitting at the target frame path),
  - `parent_type_mismatch` (regular file blocking a required `YYYY`, `YYYY/MM`, or `YYYY/MM/DD`
    directory, reporting `blocked_ancestor`).
- **Immediate unsafe-target refusal:** Non-canonical or symlink/non-directory `--target` root
  paths fail immediately during root validation (`INVALID_INPUT`), while symlinks, FIFOs,
  character/block devices, Unix sockets, cross-device entries, or nested mounts on any traversed
  parent directory or target frame path fail closed immediately (`TARGET_INVALID_TYPE` /
  `TARGET_NESTED_MOUNT`) without blocking on FIFOs or following symlinks
  (`O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`).
- **Bidirectional backup-repository protection:** `restore-receipt.json` binds path-free backup
  ancestry (`source_dest_key`, `source_dest_ancestors`, `source_dest_mount_major_minor`,
  `source_dest_mount_relpath_sha256`, and `source_dest_mount_prefix_sha256s`), so `merge-preview`
  and `merge-apply` reject `--target` overlapping the backup repository in either direction,
  including bind-mounted subdirectories or parents of `--dest` (`TARGET_DEST_OVERLAP`).
- **Ownership and mode note for future live-merge authorization:** Newly created target date
  directories (`0700`) and newly merged frames (`0600`) are created private-by-default under the
  CLI's `umask 077`. Before any separately authorized live merge into a container-shared
  `TIMELAPSE_HOST_DIR` (where the app container may run under UID `10001`), verify caller UID /
  directory read permissions as part of that operational handoff.

`plan_sha256` is the SHA-256 of canonical JSON binding `run_id`, `restore_id`, `manifest_sha256`,
hashed scratch/target identities (`dev`, `ino`, `root_sha256`, `mount_major_minor`,
`mount_relpath_sha256` — emitting no raw host paths), summary counts, and the complete sorted
`exact_matches`, `to_add`, and `conflicts` lists. Passing `--summary-only` omits `exact_matches`
and `to_add` from stdout while keeping `plan_sha256` byte-identical.

## Explicit non-destructive merge and fault safety (`C14-b`)

`merge-apply` requires `--confirm-plan <64hex>` (`CONFIRMATION_REQUIRED` / `INVALID_CONFIRMATION`
otherwise) and holds both `<scratch>/.c14-restore.lock` and a Linux directory-descriptor `flock` on
`--target` (`TARGET_BUSY` on contention, writing **zero** lockfiles into `--target`).

- **No overwrites and fail-closed conflicts:** Fresh applies recompute the preview and fail closed
  before any write if `plan_sha256 != --confirm-plan` (`PLAN_MISMATCH`) or `conflict_count > 0`
  (`MERGE_CONFLICTS`). No `--overwrite` or silent-skip mode exists in `BW-C14`.
- **Atomic per-file publication and readback:** Each missing frame is copied from verified scratch
  into a path-bound deterministic temp file `.c14-merge-tmp-<merge_id>-<sha256_prefix16>.tmp` via
  `O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC` (`0600`), SHA-256 verified, timestamped with
  original `mtime_ns`, `fsync`ed, published via Linux `renameat2(RENAME_NOREPLACE)` + directory
  `fsync`, and independently read back to verify exact bytes, `mtime_ns`, `nlink == 1`, and inode
  disjointness from scratch. A concurrent creator at the target path fails atomically with `EEXIST`
  (`MERGE_CONFLICT_RACE`), unlinking only our own temp file and leaving the existing target file
  untouched.
- **Durable crash/restart resume (`merge-journal.json`):** Written atomically (`.c14-journal.tmp` +
  `fsync` + `os.replace` + scratch dir `fsync`) before the first target write and after every
  published frame. To keep checkpoint size strictly bounded even at 100,000 frames with 255-byte
  filenames (well under the 16 MiB metadata limit enforced on both writes and reads), the journal
  records compact per-manifest `plan_states` (`0`/`1`/`2`) and `completed_mask` (`0`/`1`) bitstrings
  instead of duplicating path lists. Scratch nested-mount checks run before lock acquisition, and
  `.c14-restore.lock` verifies same-device and matching mount ID before any lock truncation or write.
  On interruption (`ENOSPC` -> `INSUFFICIENT_SPACE`, `WRITE_FAILED`, `SIGKILL`,
  `MERGE_CONFLICT_RACE`, `DEADLINE_EXCEEDED`), re-running `merge-apply` with the **same**
  `--confirm-plan` and `--target`:
  1. Re-verifies scratch integrity, confirms `target_identity` (`TARGET_MISMATCH`) and
     `plan_sha256` (`PLAN_MISMATCH`), and reconstructs + rehashes the original canonical plan over
     live scratch/target identities and `plan_states` (`INTEGRITY` if any journal field was altered).
  2. Verifies all `planned_exact_matches` remain byte-identical and all previously completed
     additions still satisfy full merged-file invariants (`0600`, caller UID, exact `mtime_ns`,
     `nlink == 1`, disjoint inode from scratch, full SHA-256; `TARGET_DRIFT` otherwise).
  3. Adopts any uncheckpointed `planned_to_add` frame already landed before a crash only after
     verifying those exact metadata/inode/SHA-256 invariants and `fsync`ing both the file and its
     containing directory chain (`YYYY/MM/DD` -> `YYYY/MM` -> `YYYY` -> `--target`) before
     checkpointing (failing closed with `MERGE_CONFLICTS` if mismatched).
  4. Refuses with `TARGET_TEMP_CONFLICT` without unlinking any unproven pre-existing temp file;
     for every newly copied frame, flushes the full target directory chain (`YYYY/MM/DD` ->
     `YYYY/MM` -> `YYYY` -> `--target`) before advancing `merge-journal.json`, then marks
     `merge-journal.json` as `completed`.
  5. Re-running `merge-apply` with the same `--confirm-plan` after completion verifies full target
     closure (including merged-file metadata/inode invariants) and returns idempotent
     `{"ok":true,"already_completed":true,"copied_files":0,...}`.

## CLI reference

All subcommands emit canonical JSON on stdout (exit `0`) or `{"code":"<FIXED_CODE>","ok":false}` on
stderr (exit `1`) without raw tracebacks or private paths.

```bash
# 1. Stage a verified backup point into an empty caller-owned 0700 scratch dir
python3 -m raw_camera_backup restore-stage \
  --dest /path/to/backup \
  --scratch /path/to/empty-scratch

# 2. Optional standalone read-only re-verification of staged scratch
python3 -m raw_camera_backup restore-verify --scratch /path/to/empty-scratch

# 3. Deterministic zero-mutation merge preview (emits plan_sha256 and conflict report)
python3 -m raw_camera_backup merge-preview \
  --scratch /path/to/empty-scratch \
  --target /path/to/target-timelapse

# 4. Explicit confirmed non-destructive merge (or idempotent crash resume)
python3 -m raw_camera_backup merge-apply \
  --scratch /path/to/empty-scratch \
  --target /path/to/target-timelapse \
  --confirm-plan <64-hex-plan-sha256>
```

## Downstream Blue Whale integration seams

- **`BW-C20:I` (Integrated all-category proof):** Consumes `restore-stage`, `merge-preview`, and
  `merge-apply` for clean-host raw-media scratch reconstruction and cross-root verification.
- **`BW-C17` (Unified restore UX):** Consumes the canonical preview JSON (`can_apply`,
  `plan_sha256`, `summary`, `conflicts`, `journal_status`) and confirmation-bound `merge-apply`
  contract without rebuilding restore primitives.
- **`BW-C15` (Opt-in retention preview & audit):** Preserved backup point immutability ensures
  restore staging never alters backup point hardlink counts or metadata.
