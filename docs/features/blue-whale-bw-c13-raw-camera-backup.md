# BW-C13: Incremental raw camera and provenance backup

## Authority, C12 closure, and scope

Following Owner approval of the qualified `BW-C12` versioned-directory incremental fallback
([Blue Whale tracker](../projects/project-blue-whale.md#c12-raw-camera-recovery-fallback-qualification-2026-12-05)),
`BW-C13` delivers a permanent, repository-owned, pure-stdlib Python CLI (`raw_camera_backup/`) for
repeatable incremental backup of the configured raw-camera frame tree (`TIMELAPSE_DIR` /
`TIMELAPSE_HOST_DIR`).

- **Preserved C12 history:** Both earlier representative C12 Restic attempts (capacity refusal and
  traced 512 MiB mid-record failure) remain recorded as `INCOMPLETE` without reclassification.
  `lib/backup-engine-restic.js`, `lib/backup-engine-restic-inspection.js`, and
  `tools/blue-whale/bw-c20-synthetic-evaluation/c12-preparation.js` remain unchanged.
- **Explicit exclusions and holds:** This deliverable is source code, tests, and documentation
  only. It does **not** provision live SSH keys, edit `authorized_keys`, enable scheduled runs
  (`BW-C10`), add backup UI routes (`BW-C11`), perform live restore or merge into active camera
  folders (`BW-C14`), prune or delete published points (`BW-C15`), or deploy/restart the
  application container.
- **Historical upload honesty:** Backing up the configured raw-frame tree preserves frames as found
  on disk (`historical_upload_completion: false`). It does not claim historical camera uploads
  never missed a frame prior to capture.

## Architecture and runtime model

`raw_camera_backup/` uses only the Python 3.12+ standard library and executes cleanly under
`/usr/bin/python3 -I -S -B` with zero third-party packages. A single capture-and-receive core serves
both target-initiated SSH pull (`--source-ssh`, recommended) and local or mounted-directory copy
(`--source-dir`), plus standalone code-only zipapp bundling (`bundle`) for off-host targets without
a repository checkout.

| Module | Responsibility |
| --- | --- |
| `camera_contract.py` | Exact filename/timestamp/date-folder parity with `lib/camera-filename.js` and non-secret registry provenance projection. |
| `framing.py` | Canonical JSON, strict duplicate-key/depth-bounded JSON parsing, and 64 KiB length-prefixed substream framing. |
| `admission.py` | Descriptor-pinned `0700` destination checks, optional Linux `mountinfo` witness, non-blocking `flock`, hardlink-deduplicated usage accounting, `statvfs` space/inode reserves, Linux `quotactl`, and verified-point discovery. |
| `source.py` | Read-only descriptor-relative traversal (`O_NOFOLLOW`, `O_NONBLOCK`, `O_CLOEXEC`), mount-ID pinning, nested-mount refusal, 7-tuple identity diff, bounded `HashedReader`, USTAR streaming, and optional Docker `/data/timelapse` bind verification. |
| `receiver.py` | Strict streaming USTAR validation, safe hardlink reuse from verified prior points, fresh `nlink == 1` writes, shrink guard, newly written file readback SHA-256 verification, atomic `renameat2(RENAME_NOREPLACE)` publication, and read-only `verify_point()` scrubber. |
| `transport.py` | Constant-memory pipe-backed `LocalSourceSession` and hardened `SshSourceSession` enforcing strict host keys, clean environment, exit-0, and empty stderr. |
| `dispatch_ssh.py` | Read-only source session server for forced-command and manual SSH pull; ignores `SSH_ORIGINAL_COMMAND`, rejects UID 0, and validates `0700`/`0600` config ancestry. |
| `cli.py`, `__main__.py` | `backup`, `verify`, `status`, `source-serve`, and deterministic `bundle` subcommands emitting canonical JSON. |

## Camera inclusion, exclusion, and provenance contract

Frame eligibility matches the [camera contract](../hardware/camera.md) and
[`BW-C01 §4.5`](blue-whale-bw-c01-coverage-recovery-contract.md#45-raw-camera-media-and-provenance-preservation):

- **Included:** Regular JPEG files matching `YYYY/MM/DD/<prefix><14digits>.(jpg|jpeg)` with valid
  calendar/time digits matching the enclosing `YYYY/MM/DD` date directories. Arbitrary camera
  prefixes (including ASCII spaces and legal Linux filenames up to 255 UTF-8 bytes; names over 100
  UTF-8 bytes use a bounded single-key PAX `path` header alongside USTAR) are supported across
  arbitrary enclosures; no enclosure list is hard-coded.
- **Excluded or refused:**
  - Generated timelapse videos (`PUBLIC_DIR/timelapse/**`, `*.mp4`) live outside `TIMELAPSE_DIR`
    and are never captured.
  - Keeper manual uploads (`uploaded_*`) and malformed `.jpg`/`.jpeg` files inside the raw camera
    tree are refused (`SOURCE_INVALID_FILE`).
  - Non-JPEG regular sidecars are excluded from frame payloads while tracked in directory listings
    for mid-capture drift detection.
  - Empty source roots (`SOURCE_EMPTY`), symlinks/FIFOs/devices (`SOURCE_INVALID_TYPE`), and
    nested mounts below the source root (`SOURCE_NESTED_MOUNT`) fail closed.
- **Parity enforcement:** `tests/raw-camera-backup-contract.test.js` runs shared edge vectors
  directly against both `lib/camera-filename.js` and `raw_camera_backup/camera_contract.py` during
  `npm test` so naming and `project_camera_registry` rules cannot silently diverge.
- **Optional provenance:** Passing `--registry-file` (local mode) or `registry_path` (source config)
  projects only non-secret `[{id, camera_prefix}]` camera-owner entries into `expected.json`,
  dropping demo/reference entries, notes, and any unrelated keys.

## On-disk v1 point format and C12 continuity

Each published backup point in `<dest>` (mode `0700`, caller-owned) is immutable and self-contained:

```text
<dest>/
  .c13-backup.lock                  # 0600 non-blocking flock held only during mutating runs
  point-<32hex>/                    # 0700 published via renameat2(RENAME_NOREPLACE)
    frames/YYYY/MM/DD/<frame>.jpg   # 0600 original bytes + nanosecond mtime_ns
    expected.json                   # 0600 canonical sorted manifest {version,run_id,inventory_ns,files}
    source-index.json               # 0600 7-tuple source identity index + capture stats
  receipt-<32hex>.json              # 0600 canonical verified point receipt
```

- **Seamless C12 continuity (`--mode auto`):** `DestinationGuard.discover_verified_points()`
  recognizes verified `VERIFIED_AS_FOUND`, `VERIFIED_INCREMENTAL_POINT`, and
  `VERIFIED_RAW_CAMERA_POINT` receipts whose `manifest_sha256` matches `point-<id>/expected.json`:
  - No verified point -> `full` seed capture.
  - Latest verified point lacks `source-index.json` (e.g., C12 baseline `VERIFIED_AS_FOUND`) ->
    `bind` mode hashes source locally once, hardlink-reuses matching baseline frames with 0 network
    retransfer, and writes `source-index.json`.
  - Latest verified point has `source-index.json` -> `incremental` mode compares full 7-tuple
    source identity `(size, mtime_ns, ctime_ns, dev, ino, uid, mode)` per
    [`BW-C01 §8.4`](blue-whale-bw-c01-coverage-recovery-contract.md#84-incremental-integrity-lineage-and-verification-rules),
    opening **0 unchanged JPEG payloads**, reading **0 unchanged bytes**, and transferring **0
    unchanged bytes**.
- **Hardlink semantics and isolation:** Unchanged frames are hardlinked from the verified prior
  point into the new point. Hardlinking updates inode link count (`st_nlink`) and `st_ctime` only;
  bytes, paths, and `st_mtime_ns` are never modified through a shared inode. Replaced files (including
  same-size/same-mtime edits detected via `ctime_ns`) always write onto a brand-new `nlink == 1`
  inode so older points remain intact.
- **Fail-closed shrink guard:** Regardless of mode (`auto`, `full`, `bind`, `incremental`, explicit
  `--base-point`, or `--dry-run`), if any path from the latest locally published verified point is
  absent from the source inventory, `backup` refuses with `SOURCE_FILES_REMOVED` before creating
  staging directories unless `--allow-removals` is explicitly passed. Even with `--allow-removals`,
  prior verified points retain their hardlinks to removed files untouched. Local mode also rejects
  overlapping `--source-dir` and `--dest` paths (including aliases) before taking the destination
  lock.
- **Corruption visibility and interrupted publication recovery:** Bare `verify` and `verify --all`
  fail closed (`INTEGRITY`) if any `point-*` directory or `receipt-*.json` file is missing, damaged,
  or disagrees with its recorded `manifest_sha256` or `source_index_sha256`; damaged points are never
  silently skipped or downgraded to legacy `bind`. If a crash occurs between the two publication
  renames (leaving a `point-<id>` directory with a matching `pending-receipt-<id>.json`), `status`
  reports it under `incomplete_publications` and `backup` refuses with `INCOMPLETE_PUBLICATION` until
  the operator runs `recover-publication --dest <dest>` (which runs a full SHA-256 readback scrub of
  the point before completing the final atomic receipt rename).
- **Monotonic publication order:** Each C13 receipt records a monotonic `published_seq` counter
  alongside local `published_ns` so wall-clock rollbacks cannot cause a newly published point to sort
  behind an older point or weaken the shrink guard.
- **Bitrot and verification disclosure (`BW-C01 §8.4(4)`):** Routine `incremental` backups verify
  every newly written file by independent readback SHA-256 and verify structural/metadata closure
  across all point files, but intentionally do **not** reread unchanged historical JPEGs. Hash reuse
  cannot detect arbitrary silent storage bitrot on historical destination blocks; run explicit
  on-demand `verify` for full SHA-256 readback scrubbing.

## CLI reference

`backup`, `verify`, `status`, `recover-publication`, and `bundle` emit canonical JSON on stdout (exit `0`) or
`{"code":"<FIXED_CODE>","ok":false}` on stderr (exit `1`) without exposing raw tracebacks or private
paths. The source-side `source-serve` / `dispatch_ssh` server uses its binary framed protocol on
stdout and emits only the fixed plain-text sentinel `C13_SOURCE_REFUSED` on stderr on refusal.

```bash
# Dry-run plan against a local source (zero writes, zero JPEG opens in incremental mode)
python3 -m raw_camera_backup backup --source-dir /path/to/timelapse --dest /path/to/backup --dry-run

# Routine auto backup over SSH forced-command using a dedicated read-only key
python3 -I -S -B /path/to/raw_camera_backup.pyz backup \
  --source-ssh backup-user@source-host \
  --forced-command \
  --identity-file ~/.ssh/id_ed25519_gaia_camera_ro \
  --dest /path/to/backup

# Read-only status summary (latest cutoff, RPO age, pending staging dirs, disk usage)
python3 -m raw_camera_backup status --dest /path/to/backup

# Explicit full SHA-256 readback scrub of latest point (or --all / --point <run_id>)
python3 -m raw_camera_backup verify --dest /path/to/backup --all

# Complete an interrupted publication (full SHA-256 scrub + atomic receipt rename)
python3 -m raw_camera_backup recover-publication --dest /path/to/backup

# Build a deterministic, zero-dependency zipapp for the backup target
python3 -m raw_camera_backup bundle --output /path/to/raw_camera_backup.pyz
```

## Opt-in read-only SSH forced-command setup and key rotation

By default, `backup --source-ssh` works manually with existing operator SSH credentials and an
explicit `--remote-command`. For non-interactive manual runs without granting shell or write access
on the Gaia source host, an operator may optionally configure a dedicated forced-command key:

1. **Build and pin the zipapp on both hosts:** Build `raw_camera_backup.pyz` via `bundle`, copy it
   to a caller-owned `0700` directory with mode `0600`, and verify identical `sha256sum` on source
   and target.
2. **Create a private source config (`0700` parent dir, `0600` file, non-root owner):**

   Prefer a pinned `source_root` with `expected_root_sha256_prefix` (12–64 lowercase hex characters)
   for least-privilege read-only access without granting Docker socket access:

   ```json
   {
     "source_root": "/path/to/timelapse",
     "expected_root_sha256_prefix": "<12-to-64-hex-sha256-prefix-of-source-root>",
     "max_files": 100000,
     "max_bytes": 107374182400,
     "max_wall_seconds": 7200
   }
   ```

   Optional `container_name` cross-checks the container's `/data/timelapse` bind mount via Docker
   inspect (and requires `expected_root_sha256_prefix` to be set); note that using `container_name`
   requires `/var/run/docker.sock` access for that non-root account, which is effectively
   host-privileged on the source host and should only be used if that trade-off is acceptable.
3. **Restrict the dedicated key in the source host's `~/.ssh/authorized_keys`:**

   ```text
   command="/usr/bin/python3 -I -S -B /path/to/raw_camera_backup.pyz source-serve --forced-command --config /path/to/source.json",restrict,no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 <PUBKEY> gaia-camera-ro-v1
   ```

   `dispatch_ssh.py` ignores `SSH_ORIGINAL_COMMAND`, rejects UID 0, enforces `0700`/`0600` config
   ancestry, opens camera frames strictly `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, and
   never writes to the source host.
4. **Zero-downtime key rotation:**
   1. Generate a fresh `ed25519` keypair on the backup target (`chmod 0600` private key).
   2. Append a second `command="...",restrict,...` line for the new public key (`gaia-camera-ro-v2`)
      to the source host's `authorized_keys` without removing the old line yet.
   3. Run `backup --dry-run` (then one real `backup`) using `--identity-file <new_key>` and confirm
      `{"ok":true,...}` with exit `0`.
   4. Remove the old key's line (`gaia-camera-ro-v1`) from `authorized_keys`.
   5. Confirm `--identity-file <old_key> --dry-run` now fails closed (exit `1`), and securely remove
      the retired private key from the target.

## Downstream Blue Whale integration seams

- **`BW-C14` (Scratch restore & explicit merge):** Implemented in
  [`docs/features/blue-whale-bw-c14-raw-camera-restore.md`](blue-whale-bw-c14-raw-camera-restore.md)
  (`restore-stage`, `restore-verify`, `merge-preview`, and `merge-apply`); consumes
  `point-<id>/{frames,expected.json}` and `verify_point()` directly to stage verified restores into
  isolated `0700` scratch, compute deterministic dry-run conflict previews, and merge missing files
  non-destructively on explicit plan-digest confirmation.
- **`BW-C10` (Opt-in scheduling):** Invokes `backup --batch` on an explicit opt-in daily schedule
  once authorized; C13 remains manual-only (`schedule_enabled: false`).
- **`BW-C11` (Backup health & storage UX):** Consumes the bounded JSON emitted by `status`
  (`latest_point`, `rpo_age_seconds`, `pending_dirs`, `allocation`, `bitrot_scrub_note`).
- **`BW-C15` (Opt-in retention preview & audited pruning):** Operates safely on immutable `point-*`
  directories because hardlink reference counts prevent deleting an older point from losing frames
  referenced by newer points.
