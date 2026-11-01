"""Collect deterministic data mount metadata and ACL status using isolated stdlib Python."""

import errno
import hashlib
import json
import os
import stat
import sys


def _inspect_open_fd(fd: int, full_path: str, expected_existing: dict | None = None) -> dict:
    st1 = os.fstat(fd)
    if not stat.S_ISDIR(st1.st_mode) or stat.S_ISLNK(st1.st_mode):
        sys.exit(2)

    proc_path = f"/proc/self/fd/{fd}"
    try:
        proc_st1 = os.stat(proc_path)
    except OSError:
        sys.exit(2)

    if (proc_st1.st_dev, proc_st1.st_ino) != (st1.st_dev, st1.st_ino):
        sys.exit(2)

    acl_access = None
    acl_default = None

    for attr, is_default in (
        ("system.posix_acl_access", False),
        ("system.posix_acl_default", True),
    ):
        try:
            val = os.getxattr(proc_path, attr)  # follow_symlinks=True
            h = hashlib.sha256(val).hexdigest()
            if is_default:
                acl_default = h
            else:
                acl_access = h
        except OSError as e:
            if e.errno == errno.ENODATA:
                continue
            # Non-ENODATA (ENOTSUP, EACCES, EPERM, etc.) must fail closed
            sys.exit(2)

    # Trailing fstat verification
    st2 = os.fstat(fd)
    if (
        st1.st_dev != st2.st_dev
        or st1.st_ino != st2.st_ino
        or st1.st_uid != st2.st_uid
        or st1.st_gid != st2.st_gid
        or st1.st_mode != st2.st_mode
    ):
        sys.exit(2)

    try:
        proc_st2 = os.stat(proc_path)
    except OSError:
        sys.exit(2)

    if (proc_st2.st_dev, proc_st2.st_ino) != (st1.st_dev, st1.st_ino):
        sys.exit(2)

    mode_bits = int(st1.st_mode & 0o7777)
    rec = {
        "path": full_path,
        "dev": str(st1.st_dev),
        "ino": str(st1.st_ino),
        "uid": int(st1.st_uid),
        "gid": int(st1.st_gid),
        "mode": mode_bits,
        "setuid": bool(st1.st_mode & stat.S_ISUID),
        "setgid": bool(st1.st_mode & stat.S_ISGID),
        "sticky": bool(st1.st_mode & stat.S_ISVTX),
        "aclAccess": acl_access,
        "aclDefault": acl_default,
    }

    if expected_existing is not None and rec != expected_existing:
        sys.exit(2)

    return rec


def _traverse_and_record(target_path: str, records: dict[str, dict]) -> None:
    if not os.path.isabs(target_path) or os.path.normpath(target_path) != target_path:
        sys.exit(2)

    try:
        cur_fd = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        sys.exit(2)

    try:
        if "/" in records:
            records["/"] = _inspect_open_fd(cur_fd, "/", expected_existing=records["/"])
        else:
            records["/"] = _inspect_open_fd(cur_fd, "/")

        comps = [c for c in target_path.split("/") if c]
        cur_path = ""
        for comp in comps:
            cur_path = cur_path + "/" + comp
            try:
                next_fd = os.open(
                    comp, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd
                )
            except OSError:
                sys.exit(2)
            os.close(cur_fd)
            cur_fd = next_fd
            if cur_path in records:
                records[cur_path] = _inspect_open_fd(
                    cur_fd, cur_path, expected_existing=records[cur_path]
                )
            else:
                records[cur_path] = _inspect_open_fd(cur_fd, cur_path)
    finally:
        os.close(cur_fd)


def _collect_host(paths: list[str]) -> dict:
    records: dict[str, dict] = {}
    canonical_roots = sorted(set(paths))
    for p in paths:
        _traverse_and_record(p, records)

    roots = [records[p] for p in canonical_roots]
    ancestor_paths = sorted(set(records.keys()) - set(canonical_roots))
    ancestors = [records[p] for p in ancestor_paths]

    return {"roots": roots, "ancestors": ancestors}


def _collect_container(paths: list[str]) -> list[dict]:
    records: dict[str, dict] = {}
    for p in paths:
        _traverse_and_record(p, records)

    return [records[p] for p in paths]


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(2)
    mode = sys.argv[1]
    paths = sys.argv[2:]

    if mode == "host":
        result = _collect_host(paths)
    elif mode == "container":
        result = _collect_container(paths)
    else:
        sys.exit(2)

    sys.stdout.write(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
