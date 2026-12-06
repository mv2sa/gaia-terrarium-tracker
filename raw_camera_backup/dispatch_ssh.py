"""Restricted source-side session protocol."""
import argparse
import hashlib
import os
import re
import signal
import stat
import sys
import time

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
    __package__ = "raw_camera_backup"

from raw_camera_backup import camera_contract, framing, source

READY_PREFIX = "C13-READY "
DONE_OK_PREFIX = "C13-DONE-OK "
PLAN_OK_PREFIX = "C13-PLAN-OK "
MAX_COMMANDS = 4
MAX_PRIOR_JSON = 16 * 1024 * 1024
MAX_WALL_SECONDS = 7200
_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


def parse_prior_payload(mode, raw_bytes):
    try:
        if mode == "full":
            if raw_bytes != b"":
                raise ValueError
            return None
        if mode not in ("bind", "incremental"):
            raise ValueError
        obj = framing.parse_strict_json(raw_bytes, max_bytes=MAX_PRIOR_JSON)
        allowed_top = ({"files", "version", "run_id", "inventory_ns", "provenance"}
                       if mode == "bind" else
                       {"files", "version", "run_id", "mode", "inventory_ns", "stats"})
        if (not isinstance(obj, dict) or "files" not in obj or set(obj) - allowed_top
                or not isinstance(obj["files"], list)):
            raise ValueError
        keys = (("size", "mtime_ns", "sha256") if mode == "bind" else
                (*source.SOURCE_IDENTITY_FIELDS, "sha256"))
        result = {}
        for item in obj["files"]:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                raise ValueError
            path = item["path"]
            camera_contract.validate_relative_frame_path(path)
            if path in result or not all(k in item for k in keys):
                raise ValueError
            result[path] = {key: item[key] for key in keys}
            if (any(not isinstance(item[k], int) or isinstance(item[k], bool)
                    for k in keys if k != "sha256") or item["size"] < 0
                    or not isinstance(item["sha256"], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])):
                raise ValueError
        return result
    except (framing.FramingError, camera_contract.ContractError, KeyError, TypeError) as exc:
        raise ValueError("invalid prior payload") from exc


def _private_read(path, limit):
    path = os.fspath(path)
    if (not isinstance(path, str) or not os.path.isabs(path) or os.path.normpath(path) != path
            or os.path.realpath(path) != path):
        raise ValueError("invalid path")
    parts = path.strip("/").split("/")
    fd = os.open("/", _DIR)
    try:
        for i, part in enumerate(parts[:-1]):
            st = os.fstat(fd)
            current = "/" + "/".join(parts[:i]) if i else "/"
            sticky = current in ("/tmp", "/var/tmp") and st.st_uid == 0 and st.st_mode & stat.S_ISVTX
            if st.st_uid not in (0, os.geteuid()) or (st.st_mode & 0o022 and not sticky):
                raise ValueError("unsafe ancestor")
            child = os.open(part, _DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
            raise ValueError("unsafe parent")
        child = os.open(parts[-1], _FILE, dir_fd=fd)
        try:
            st = os.fstat(child)
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                    or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                    or st.st_size > limit):
                raise ValueError("unsafe file")
            data = bytearray()
            while len(data) <= limit:
                chunk = os.read(child, min(65536, limit + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
            fields = ("st_dev", "st_ino", "st_uid", "st_mode", "st_nlink", "st_size",
                      "st_mtime_ns", "st_ctime_ns")
            after = os.fstat(child)
            if len(data) > limit or any(getattr(st, k) != getattr(after, k) for k in fields):
                raise ValueError("changed file")
            return bytes(data)
        finally:
            os.close(child)
    finally:
        os.close(fd)


def load_source_config(config_path):
    config = framing.parse_strict_json(_private_read(config_path, 16384), max_bytes=16384)
    allowed = {"source_root", "container_name", "expected_root_sha256_prefix", "registry_path",
               "max_files", "max_bytes", "max_wall_seconds"}
    if not isinstance(config, dict) or set(config) - allowed:
        raise ValueError("invalid config")
    for key in ("source_root", "container_name", "expected_root_sha256_prefix", "registry_path"):
        if key in config and (not isinstance(config[key], str) or not config[key]):
            raise ValueError("invalid config")
    if not config.get("source_root") and not config.get("container_name"):
        raise ValueError("missing source")
    pin = config.get("expected_root_sha256_prefix")
    if pin is not None and not re.fullmatch(r"[0-9a-f]{12,64}", pin):
        raise ValueError("invalid root pin")
    if config.get("container_name") and pin is None:
        raise ValueError("missing root pin")
    for key in ("max_files", "max_bytes", "max_wall_seconds"):
        if key in config and (not isinstance(config[key], int) or isinstance(config[key], bool)
                              or config[key] <= 0):
            raise ValueError("invalid limit")
    if config.get("max_wall_seconds", MAX_WALL_SECONDS) > MAX_WALL_SECONDS:
        raise ValueError("invalid wall time")
    if "registry_path" in config:
        registry = framing.parse_strict_json(_private_read(config["registry_path"], 256 * 1024),
                                             max_bytes=256 * 1024)
        config = {**config, "provenance": camera_contract.project_camera_registry(registry)}
    return config


def _line(stream, limit):
    line = stream.readline(limit + 1)
    if not line.endswith(b"\n") or len(line) > limit:
        raise ValueError("invalid line")
    return line.decode("ascii")[:-1]


def _exact(stream, size):
    chunks = []
    while size:
        chunk = stream.read(min(size, 65536))
        if not chunk:
            raise ValueError("truncated input")
        chunks.append(chunk)
        size -= len(chunk)
    return b"".join(chunks)


def _send(stream, data):
    view = memoryview(data)
    while view:
        count = stream.write(view)
        if isinstance(count, bool) or not isinstance(count, int) or not 0 < count <= len(view):
            raise ValueError("write failed")
        view = view[count:]
    stream.flush()


def serve_session(source_root, stdin_buf, stdout_buf, *, provenance=None, binding_check=None,
                  max_files=source.DEFAULT_MAX_FILES, max_bytes=source.DEFAULT_MAX_BYTES,
                  wall_seconds=MAX_WALL_SECONDS):
    deadline = time.monotonic() + wall_seconds

    def check():
        if time.monotonic() >= deadline:
            raise TimeoutError

    hello = _line(stdin_buf, 128).split(" ")
    if len(hello) != 2 or hello[0] != "HELLO":
        raise ValueError("invalid hello")
    session_id = framing.validate_run_id(hello[1])
    source.plan_capture(source_root, mode="full", check=check, max_files=max_files,
                        max_bytes=max_bytes)
    if binding_check:
        binding_check()
    _send(stdout_buf, (READY_PREFIX + session_id + "\n").encode())
    commands = 0
    while True:
        check()
        parts = _line(stdin_buf, 160).split(" ")
        if parts == ["DONE", session_id]:
            if not commands:
                raise ValueError("empty session")
            if binding_check:
                binding_check()
            _send(stdout_buf, (DONE_OK_PREFIX + session_id + "\n").encode())
            return commands
        if commands >= MAX_COMMANDS or not parts or parts[0] not in ("PLAN", "CMD"):
            raise ValueError("invalid command")
        is_cmd = parts[0] == "CMD"
        if len(parts) != (4 if is_cmd else 3):
            raise ValueError("invalid command")
        mode, length = parts[1], parts[-1]
        if not re.fullmatch(r"0|[1-9][0-9]*", length) or len(length) > 8:
            raise ValueError("invalid length")
        size = int(length)
        if size > MAX_PRIOR_JSON:
            raise ValueError("invalid length")
        run_id = framing.validate_run_id(parts[2]) if is_cmd else None
        prior = parse_prior_payload(mode, _exact(stdin_buf, size))
        commands += 1
        if is_cmd:
            writer = framing.FrameWriter(stdout_buf, check=check)
            source.capture_incremental(source_root, writer, run_id, mode=mode, prior_index=prior,
                                       provenance=provenance, check=check,
                                       binding_check=binding_check, max_files=max_files,
                                       max_bytes=max_bytes)
            writer.finish_stream()
            _send(stdout_buf, (framing.CMD_OK_PREFIX + run_id + "\n").encode())
        else:
            plan = source.plan_capture(source_root, mode=mode, prior_index=prior, check=check,
                                       max_files=max_files, max_bytes=max_bytes)
            _send(stdout_buf, PLAN_OK_PREFIX.encode() + framing.canonical_json(plan))


def main(argv=None):
    try:
        if os.geteuid() == 0:
            raise ValueError("root forbidden")
        class QuietParser(argparse.ArgumentParser):
            def error(self, message):
                raise ValueError(message)

        parser = QuietParser(add_help=False)
        parser.add_argument("--forced-command", action="store_true")
        parser.add_argument("--config")
        parser.add_argument("--source-root")
        parser.add_argument("--wall-seconds", type=int, default=MAX_WALL_SECONDS)
        args = parser.parse_args(argv)
        if (args.forced_command and (not args.config or args.source_root)
                or args.config and args.source_root or not (args.config or args.source_root)):
            raise ValueError("invalid arguments")
        config = load_source_config(args.config) if args.config else {"source_root": args.source_root}
        wall = min(args.wall_seconds, config.get("max_wall_seconds", MAX_WALL_SECONDS))
        if not 0 < wall <= MAX_WALL_SECONDS:
            raise ValueError("invalid wall time")
        root = config.get("source_root")
        binding = None
        if config.get("container_name"):
            def binding():
                resolved = source.resolve_docker_timelapse_root(
                    config["container_name"], config.get("expected_root_sha256_prefix"))
                if resolved != root:
                    raise ValueError("binding changed")
            resolved = source.resolve_docker_timelapse_root(
                config["container_name"], config.get("expected_root_sha256_prefix"))
            if root and root != resolved:
                raise ValueError("binding mismatch")
            root = resolved
        elif config.get("expected_root_sha256_prefix"):
            digest = hashlib.sha256(root.encode()).hexdigest()
            if not digest.startswith(config["expected_root_sha256_prefix"]):
                raise ValueError("binding mismatch")

        def terminate(signum, frame):
            raise TimeoutError

        for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, terminate)
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
        signal.setitimer(signal.ITIMER_REAL, wall)
        serve_session(root, sys.stdin.buffer, sys.stdout.buffer, binding_check=binding,
                      provenance=config.get("provenance"), wall_seconds=wall,
                      max_files=config.get("max_files", source.DEFAULT_MAX_FILES),
                      max_bytes=config.get("max_bytes", source.DEFAULT_MAX_BYTES))
        return 0
    except BaseException:
        try:
            os.write(2, b"C13_SOURCE_REFUSED\n")
        except OSError:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
