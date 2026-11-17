#!/usr/bin/python3
"""Minimal exact-PID wait4 launcher for the bounded C12 measurement lane."""
import json
import os
import re
import sys


emitted_bytes = 0


def emit(frame):
    global emitted_bytes
    data = (json.dumps(frame, separators=(",", ":")) + "\n").encode("ascii")
    emitted_bytes += len(data)
    if emitted_bytes > 4096:
        os._exit(125)
    view = memoryview(data)
    while view:
        written = os.write(4, view)
        view = view[written:]


def main():
    if len(sys.argv) < 3 or sys.argv[1] != "--" or not re.fullmatch(r"/[A-Za-z0-9._/-]+", sys.argv[2]):
        return 125
    executable = sys.argv[2]
    argv = sys.argv[2:]
    try:
        pid = os.posix_spawn(executable, argv, os.environ,
                             file_actions=[(os.POSIX_SPAWN_CLOSE, 3),
                                           (os.POSIX_SPAWN_CLOSE, 4)])
        emit({"type": "started", "pid": pid})
        while True:
            try:
                waited, status, usage = os.wait4(pid, 0)
                break
            except InterruptedError:
                continue
        completed = {
            "type": "completed", "pid": waited,
            "exitCode": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
            "signal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None,
            "rssBytes": int(usage.ru_maxrss * 1024),
            "userCpuUs": int(usage.ru_utime * 1_000_000),
            "systemCpuUs": int(usage.ru_stime * 1_000_000),
        }
        emit(completed)
        return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
    except Exception:
        return 125


if __name__ == "__main__":
    sys.exit(main())
