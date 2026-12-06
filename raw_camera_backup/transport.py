"""Local and restricted SSH camera source transports."""
import math
import os
import re
import secrets
import select
import stat
import subprocess
import threading
import time

from . import dispatch_ssh, framing, source


class TransportError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


class _DeadlinePipeReader:
    def __init__(self, raw_stream, check_fn, deadline, cancelled_event):
        self.raw, self.check = raw_stream, check_fn
        self.deadline, self.cancelled = deadline, cancelled_event

    def read(self, size=-1):
        self.check()
        if self.deadline is not None:
            while True:
                self.check()
                if self.cancelled.is_set():
                    raise TransportError("DEADLINE_EXCEEDED")
                timeout = max(0.0, min(0.25, self.deadline - time.monotonic()))
                ready, _, _ = select.select([self.raw.fileno()], [], [], timeout)
                self.check()
                if ready:
                    break
        return self.raw.read(size)

    def close(self):
        self.raw.close()


class LocalSourceSession:
    def __init__(self, source_root, *, provenance=None, max_files=source.DEFAULT_MAX_FILES,
                 max_bytes=source.DEFAULT_MAX_BYTES, binding_check=None, deadline=None):
        if deadline is not None and (isinstance(deadline, bool)
                or not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
            raise TransportError("INVALID_TIMEOUT")
        self.source_root, self.provenance = source_root, provenance
        self.max_files, self.max_bytes, self.binding_check = max_files, max_bytes, binding_check
        self.deadline = deadline
        self._cancelled = threading.Event()
        self.thread = self.reader = None
        self.error = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, *args):
        self._cancelled.set()
        if self.reader:
            self.reader.close()
            self.reader = None
        if self.thread:
            timeout = (2.0 if self.deadline is None else
                       max(0.0, min(0.5, self.deadline - time.monotonic())))
            self.thread.join(timeout=timeout)
            alive = self.thread.is_alive()
            self.thread = None
            if alive and exc_type is None:
                raise TransportError("DEADLINE_EXCEEDED")

    def _check(self):
        if self._cancelled.is_set() or (self.deadline is not None
                                        and time.monotonic() >= self.deadline):
            raise TransportError("DEADLINE_EXCEEDED")

    def _run_bounded(self, fn):
        self._check()
        if self.deadline is None:
            return fn()
        result = []

        def run():
            try:
                result.append((True, fn()))
            except BaseException as exc:
                result.append((False, exc))

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        thread.join(timeout=max(0.001, self.deadline - time.monotonic()))
        if thread.is_alive():
            self._cancelled.set()
            raise TransportError("DEADLINE_EXCEEDED")
        ok, value = result[0]
        if not ok:
            raise value
        self._check()
        return value

    def ready(self):
        try:
            def run():
                source.plan_capture(self.source_root, mode="full", max_files=self.max_files,
                                    max_bytes=self.max_bytes, check=self._check)
                if self.binding_check:
                    self.binding_check()
                return True
            return self._run_bounded(run)
        except source.SourceError as exc:
            raise TransportError(exc.code) from exc

    def plan(self, mode, prior_bytes=b""):
        prior = dispatch_ssh.parse_prior_payload(mode, prior_bytes)
        try:
            return self._run_bounded(
                lambda: source.plan_capture(self.source_root, mode=mode, prior_index=prior,
                                            max_files=self.max_files, max_bytes=self.max_bytes,
                                            check=self._check))
        except source.SourceError as exc:
            raise TransportError(exc.code) from exc

    def request(self, mode, run_id, prior_bytes=b""):
        if self.thread:
            self.finish()
        self._check()
        framing.validate_run_id(run_id)
        prior = dispatch_ssh.parse_prior_payload(mode, prior_bytes)
        read_fd, write_fd = os.pipe()
        self.reader = os.fdopen(read_fd, "rb", buffering=0)
        self.error = None

        def produce():
            try:
                with os.fdopen(write_fd, "wb", buffering=0) as out:
                    writer = framing.FrameWriter(out, check=self._check)
                    source.capture_incremental(
                        self.source_root, writer, run_id, mode=mode, prior_index=prior,
                        provenance=self.provenance, binding_check=self.binding_check,
                        max_files=self.max_files, max_bytes=self.max_bytes, check=self._check)
                    writer.finish_stream()
                    out.write((framing.CMD_OK_PREFIX + run_id + "\n").encode("ascii"))
            except BaseException as exc:
                self.error = exc

        self.thread = threading.Thread(target=produce, daemon=True)
        self.thread.start()
        stream = _DeadlinePipeReader(self.reader, self._check, self.deadline, self._cancelled)
        return framing.FramedSubstream(stream, run_id, check=self._check)

    def finish(self):
        if self.thread:
            timeout = (2.0 if self.deadline is None else
                       max(0.0, min(2.0, self.deadline - time.monotonic())))
            self.thread.join(timeout=timeout)
            if self.thread.is_alive():
                self._cancelled.set()
                self.reader.close()
                self.reader = None
                timeout = (2.0 if self.deadline is None else
                           max(0.0, min(0.5, self.deadline - time.monotonic())))
                self.thread.join(timeout=timeout)
                if self.thread.is_alive():
                    self.thread = None
                    raise TransportError("DEADLINE_EXCEEDED")
            if self.reader:
                self.reader.close()
                self.reader = None
            self.thread = None
            self._cancelled.clear()
            if self.error:
                error, self.error = self.error, None
                if isinstance(error, TransportError):
                    raise error
                if isinstance(error, source.SourceError):
                    raise TransportError(error.code) from error
                raise TransportError("SOURCE_FAILED") from error
        return True


class SshSourceSession:
    def __init__(self, target, *, remote_command=None, forced_command=False, identity_file=None,
                 host_key_alias=None, known_hosts_file=None, port=None, batch_mode=None,
                 connect_timeout=10, deadline=None, popen_impl=None):
        if (not isinstance(target, str) or target.startswith("-") or
                not re.fullmatch(r"(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._:-]+", target)):
            raise TransportError("INVALID_TARGET")
        if not forced_command and (not isinstance(remote_command, str) or not remote_command.strip()):
            raise TransportError("REMOTE_COMMAND_REQUIRED")
        if (port is not None and (not isinstance(port, int) or isinstance(port, bool)
                                  or not 1 <= port <= 65535)):
            raise TransportError("INVALID_PORT")
        if (not isinstance(connect_timeout, int) or isinstance(connect_timeout, bool)
                or not 1 <= connect_timeout <= 120):
            raise TransportError("INVALID_TIMEOUT")
        if host_key_alias is not None and (not isinstance(host_key_alias, str)
                or not re.fullmatch(r"[A-Za-z0-9._:-]+", host_key_alias)
                or host_key_alias.startswith("-")):
            raise TransportError("INVALID_HOST_KEY_ALIAS")
        if identity_file is not None:
            try:
                path = os.fspath(identity_file)
                if (not isinstance(path, str) or not os.path.isabs(path)
                        or os.path.realpath(path) != path or os.path.normpath(path) != path):
                    raise ValueError
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
                try:
                    st = os.fstat(fd)
                    if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                            or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1):
                        raise ValueError
                finally:
                    os.close(fd)
                identity_file = path
            except (OSError, ValueError, TypeError) as exc:
                raise TransportError("UNSAFE_IDENTITY_FILE") from exc
        if deadline is not None and (isinstance(deadline, bool)
                or not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
            raise TransportError("INVALID_TIMEOUT")
        self.target, self.remote_command, self.forced_command = target, remote_command, forced_command
        self.identity_file, self.host_key_alias = identity_file, host_key_alias
        self.known_hosts_file, self.port, self.batch_mode = known_hosts_file, port, batch_mode
        self.connect_timeout, self.deadline = connect_timeout, deadline
        self.popen_impl = popen_impl or subprocess.Popen
        self.proc = self.stderr_thread = None
        self.stderr_seen = False
        self.session_id = secrets.token_hex(16)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        if self.proc:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait()
            for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                if stream:
                    stream.close()
            if self.stderr_thread:
                self.stderr_thread.join()

    def _check(self):
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise TransportError("DEADLINE_EXCEEDED")

    def build_ssh_argv(self):
        args = []
        if self.deadline is not None:
            self._check()
            args.extend(["/usr/bin/timeout", "--foreground", "-k", "2",
                         str(max(1, math.ceil(self.deadline - time.monotonic())))])
        args.extend(["/usr/bin/ssh", "-F", "/dev/null", "-aTx", "-oStrictHostKeyChecking=yes",
                     "-oUpdateHostKeys=no", "-oVerifyHostKeyDNS=no", "-oClearAllForwardings=yes",
                     f"-oConnectTimeout={self.connect_timeout}", "-oConnectionAttempts=1",
                     "-oServerAliveInterval=15", "-oServerAliveCountMax=2"])
        if self.identity_file:
            args.extend(["-i", self.identity_file, "-oIdentitiesOnly=yes",
                         "-oPreferredAuthentications=publickey",
                         "-oBatchMode=no" if self.batch_mode is False else "-oBatchMode=yes"])
        else:
            args.extend(["-oPreferredAuthentications=password,publickey",
                         "-oBatchMode=yes" if self.batch_mode is True else "-oBatchMode=no",
                         "-oNumberOfPasswordPrompts=1"])
        if self.host_key_alias:
            args.append("-oHostKeyAlias=" + self.host_key_alias)
        if self.known_hosts_file:
            args.append("-oUserKnownHostsFile=" + os.fspath(self.known_hosts_file))
        if self.port is not None:
            args.extend(["-p", str(self.port)])
        args.extend(["--", self.target])
        if not self.forced_command:
            args.append(self.remote_command)
        return args

    def _send(self, data):
        self._check()
        try:
            dispatch_ssh._send(self.proc.stdin, data)
        except (OSError, ValueError) as exc:
            raise TransportError("SOURCE_PROTOCOL") from exc

    def _line(self, limit):
        self._check()
        try:
            return dispatch_ssh._line(self.proc.stdout, limit)
        except (OSError, ValueError, UnicodeError) as exc:
            raise TransportError("SOURCE_PROTOCOL") from exc

    def ready(self):
        env = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C",
               "HOME": os.path.expanduser("~"), "SSH_ASKPASS_REQUIRE": "never"}
        self.proc = self.popen_impl(self.build_ssh_argv(), stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)

        def drain():
            try:
                while self.proc.stderr.read(65536):
                    self.stderr_seen = True
            except (OSError, ValueError):
                self.stderr_seen = True

        self.stderr_thread = threading.Thread(target=drain, daemon=True)
        self.stderr_thread.start()
        self._send(("HELLO " + self.session_id + "\n").encode())
        if self._line(128) != dispatch_ssh.READY_PREFIX + self.session_id:
            raise TransportError("SOURCE_PROTOCOL")
        return True

    def plan(self, mode, prior_bytes=b""):
        dispatch_ssh.parse_prior_payload(mode, prior_bytes)
        self._send(f"PLAN {mode} {len(prior_bytes)}\n".encode() + prior_bytes)
        line = self._line(framing.DEFAULT_MAX_METADATA_JSON)
        if not line.startswith(dispatch_ssh.PLAN_OK_PREFIX):
            raise TransportError("SOURCE_PROTOCOL")
        try:
            return framing.parse_strict_json(line[len(dispatch_ssh.PLAN_OK_PREFIX):].encode())
        except framing.FramingError as exc:
            raise TransportError("SOURCE_PROTOCOL") from exc

    def request(self, mode, run_id, prior_bytes=b""):
        framing.validate_run_id(run_id)
        dispatch_ssh.parse_prior_payload(mode, prior_bytes)
        self._send(f"CMD {mode} {run_id} {len(prior_bytes)}\n".encode() + prior_bytes)
        return framing.FramedSubstream(self.proc.stdout, run_id, check=self._check)

    def finish(self):
        self._send(("DONE " + self.session_id + "\n").encode())
        self.proc.stdin.close()
        if self._line(128) != dispatch_ssh.DONE_OK_PREFIX + self.session_id:
            raise TransportError("SOURCE_PROTOCOL")
        trailing = self.proc.stdout.read(1)
        code = self.proc.wait()
        self.stderr_thread.join()
        if trailing or code != 0 or self.stderr_seen:
            raise TransportError("SOURCE_STDERR_OR_EXIT")
        return True
