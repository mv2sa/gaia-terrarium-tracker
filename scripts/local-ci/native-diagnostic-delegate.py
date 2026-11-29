#!/usr/bin/python3
"""Fixed diagnostic runner delegate; no lease or settlement authority."""
import ctypes
import fcntl
import json
import os
import re
import select
import signal
import stat
import sys
import time

WALL = 0x40000000
STARTUP_SECONDS = 10
NONCE = re.compile(r"[0-9a-f]{32}\Z")
TREE = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")


def require(condition):
    if not condition:
        raise RuntimeError("refused")


def canonical(path):
    return os.path.isabs(path) and os.path.realpath(path) == path


def owned(path, kind, mode=None):
    require(canonical(path))
    info = os.lstat(path)
    require(info.st_uid == os.getuid() and kind(info.st_mode))
    if mode is not None:
        require(stat.S_IMODE(info.st_mode) == mode)
    return info


def read_binding(root):
    parent = os.path.dirname(root)
    owned(parent, stat.S_ISDIR, 0o700)
    owned(root, stat.S_ISDIR, 0o700)
    path = os.path.join(parent, "python-source.json")
    require(os.environ.get("EX02_PYTHON_SNAPSHOT") == path and canonical(path))
    def binding_stat(info):
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1
                and info.st_size <= 4096)
        return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
                info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    before = binding_stat(os.lstat(path))
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        require(binding_stat(os.fstat(fd)) == before)
        raw = b""
        while len(raw) <= 4096:
            part = os.read(fd, 4097 - len(raw))
            if not part:
                break
            raw += part
        require(len(raw) == before[5] and len(raw) <= 4096
                and binding_stat(os.fstat(fd)) == before
                and binding_stat(os.lstat(path)) == before and canonical(path))
    finally:
        os.close(fd)
    text = raw.decode("utf-8", errors="strict")
    obj = json.loads(text)
    require(isinstance(obj, dict) and list(obj) == ["version", "root", "origin", "tree"]
            and json.dumps(obj, ensure_ascii=False, separators=(",", ":")) == text
            and type(obj["version"]) is int and obj["version"] == 1
            and obj["root"] == root and isinstance(obj["tree"], str)
            and TREE.fullmatch(obj["tree"]) is not None
            and isinstance(obj["origin"], str) and canonical(obj["origin"])
            and obj["origin"] != root and not root.startswith(obj["origin"] + "/"))


def validate_fds():
    seen = set()
    for fd, write in ((3, True), (4, False), (5, True)):
        info = os.fstat(fd)
        require(stat.S_ISFIFO(info.st_mode) or stat.S_ISSOCK(info.st_mode))
        access = fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE
        require(access in ((os.O_WRONLY, os.O_RDWR) if write else (os.O_RDONLY, os.O_RDWR)))
        key = (info.st_dev, info.st_ino)
        require(key not in seen)
        seen.add(key)


def subreaper():
    require(signal.getsignal(signal.SIGCHLD) == signal.SIG_DFL)
    class Sigaction(ctypes.Structure):
        _fields_ = [("handler", ctypes.c_void_p),
                    ("mask", ctypes.c_ulong * (128 // ctypes.sizeof(ctypes.c_ulong))),
                    ("flags", ctypes.c_int), ("restorer", ctypes.c_void_p)]
    libc = ctypes.CDLL(None, use_errno=True)
    disposition = Sigaction()
    require(libc.sigaction(signal.SIGCHLD, None, ctypes.byref(disposition)) == 0
            and not disposition.handler and not (disposition.flags & 2))
    try:
        os.waitpid(-1, os.WNOHANG | WALL)
    except ChildProcessError:
        pass
    else:
        raise RuntimeError("not fresh")
    value = ctypes.c_int()
    require(libc.prctl(36, 1, 0, 0, 0) == 0)
    require(libc.prctl(37, ctypes.byref(value), 0, 0, 0) == 0 and value.value == 1)


def proc_identity(pid):
    with open("/proc/%d/stat" % pid, encoding="ascii") as source:
        record = source.read()
    parts = record[record.rfind(")") + 2:].split()
    require(len(parts) >= 20 and parts[19].isdigit())
    return {"pid": pid, "ppid": int(parts[1]), "pgid": int(parts[2]),
            "sid": int(parts[3]), "start": parts[19]}


def startup_read(fd):
    data = b""
    end = time.monotonic() + STARTUP_SECONDS
    while True:
        left = end - time.monotonic()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            raise TimeoutError("startup")
        chunk = os.read(fd, 513 - len(data))
        if not chunk:
            return data
        data += chunk
        require(len(data) <= 512)


def write_status(message):
    raw = json.dumps(message, separators=(",", ":"), ensure_ascii=True).encode() + b"\n"
    require(len(raw) < 2048)
    end = time.monotonic() + STARTUP_SECONDS
    while raw:
        left = end - time.monotonic()
        if left <= 0 or not select.select([], [5], [], left)[1]:
            raise TimeoutError("status transport")
        try:
            written = os.write(5, raw)
        except BlockingIOError:
            continue
        require(written > 0)
        raw = raw[written:]


def run(node, nonce):
    require(canonical(os.getcwd()) and os.path.basename(os.getcwd()) == "checkout")
    root = os.getcwd()
    own_path = os.path.join(root, "scripts", "local-ci", "native-diagnostic-delegate.py")
    require(os.path.abspath(__file__) == own_path)
    owned(own_path, stat.S_ISREG)
    runner_path = os.path.join(root, "scripts", "local-ci", "snapshot-runner.js")
    owned(runner_path, stat.S_ISREG)
    node_info = owned(node, stat.S_ISREG)
    require(node_info.st_mode & stat.S_IXUSR and os.access(node, os.X_OK))
    require(all(name not in os.environ for name in (
        "EX02_ADMIN_PROFILE_BINDING", "EX02_PROJECT_CLOSEOUT_V2_BINDING",
        "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "PYTHONPATH",
        "PYTHONHOME")))
    read_binding(root)
    validate_fds()
    os.set_blocking(5, False)
    subreaper()
    read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
    pid = os.fork()
    if pid == 0:
        try:
            os.close(read_fd)
            os.close(5)
            os.closerange(6, write_fd)
            os.closerange(write_fd + 1, os.sysconf("SC_OPEN_MAX"))
            os.setsid()
            info = proc_identity(os.getpid())
            require(info["pid"] == info["pgid"] == info["sid"])
            raw = json.dumps(info, separators=(",", ":")).encode()
            require(len(raw) <= 512 and os.write(write_fd, raw) == len(raw))
            os.close(write_fd)
            os.set_inheritable(3, True)
            os.set_inheritable(4, True)
            os.execve(node, [node, runner_path, "diagnostic-native-closeout-v2"], dict(os.environ))
        except BaseException:
            os._exit(127)
    os.close(write_fd)
    os.close(3)
    os.close(4)
    try:
        info = json.loads(startup_read(read_fd))
    finally:
        os.close(read_fd)
    require(isinstance(info, dict) and set(info) == {"pid", "ppid", "pgid", "sid", "start"}
            and info["pid"] == pid and info["ppid"] == os.getpid()
            and info["pgid"] == pid and info["sid"] == pid
            and isinstance(info["start"], str)
            and re.fullmatch(r"(?:0|[1-9][0-9]*)", info["start"]) is not None
            and proc_identity(pid) == info)
    common = {"version": 1, "nonce": nonce, "runnerPid": pid,
              "startTicks": info["start"], "runnerPgid": pid}
    write_status({"version": 1, "kind": "runner-started",
                  **{k: v for k, v in common.items() if k != "version"}})
    got, status = os.waitpid(pid, 0)
    require(got == pid and os.WIFEXITED(status) and os.WEXITSTATUS(status) in (0, 1))
    count = 0
    while True:
        try:
            child, child_status = os.waitpid(-1, os.WNOHANG | WALL)
        except ChildProcessError:
            break
        require(child != 0 and os.WIFEXITED(child_status) and os.WEXITSTATUS(child_status) == 0)
        count += 1
        require(count <= 256)
    write_status({"version": 1, "kind": "runner-drained",
                  **{k: v for k, v in common.items() if k != "version"},
                  "exitCode": os.WEXITSTATUS(status), "signal": None,
                  "adoptedCount": count, "terminal": "echild"})
    os.close(5)


def main():
    require(len(sys.argv) == 4 and sys.argv[1] == "--closeout-v2"
            and canonical(sys.argv[2]) and NONCE.fullmatch(sys.argv[3]) is not None)
    run(sys.argv[2], sys.argv[3])


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        print("diagnostic delegate refused", file=sys.stderr)
        sys.exit(1)
