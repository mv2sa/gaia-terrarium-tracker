import io
import hashlib
import json
import os
import runpy
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock

from raw_camera_backup import dispatch_ssh, framing, receiver, transport

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
SCRIPT = os.path.join(REPO, "raw_camera_backup", "dispatch_ssh.py")


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "source")
        os.makedirs(os.path.join(self.root, "2024/02/29"))
        with open(os.path.join(self.root, "2024/02/29/cam_20240229010203.jpg"), "wb") as out:
            out.write(b"frame")
        self.config = os.path.join(self.tmp.name, "config.json")
        with open(self.config, "w", encoding="utf-8") as out:
            json.dump({"source_root": self.root}, out)
        os.chmod(self.config, 0o600)

    def command(self):
        return ["/usr/bin/python3", "-I", "-S", "-B", SCRIPT, "--forced-command",
                "--config", self.config]

    def popen(self, argv, **kwargs):
        return subprocess.Popen(self.command(), **kwargs)

    @staticmethod
    def prior(index):
        return framing.canonical_json({"files": index["files"]})

    @staticmethod
    def extract(data):
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
            return json.load(tar.extractfile("C12-SOURCE-INDEX.json"))

    def test_real_ssh_session(self):
        with transport.SshSourceSession("user@host", forced_command=True,
                                        popen_impl=self.popen) as session:
            self.assertTrue(session.ready())
            self.assertEqual(session.plan("full")["files"], 1)
            index = self.extract(session.request("full", "a" * 32).read())
            prior = self.prior(index)
            self.assertEqual(session.plan("incremental", prior)["reuse_count"], 1)
            index = self.extract(session.request("incremental", "b" * 32, prior).read())
            self.assertEqual(index["stats"]["payload_files_opened"], 0)
            self.assertEqual(index["stats"]["wire_payload_bytes_sent"], 0)
            self.assertTrue(session.finish())

    def test_local_with_receiver(self):
        dest = os.path.join(self.tmp.name, "dest")
        os.mkdir(dest, 0o700)
        with transport.LocalSourceSession(self.root) as session:
            self.assertTrue(session.ready())
            first = receiver.receive_incremental(session.request("full", "a" * 32),
                                                  dest, "stage1", "a" * 32)
            self.assertTrue(session.finish())
            prior = self.prior(first["source_index"])
            second = receiver.receive_incremental(
                session.request("incremental", "b" * 32, prior), dest, "stage2", "b" * 32,
                base_point=os.path.join(dest, "stage1"))
            self.assertEqual(second["reused_files"], 1)
            self.assertEqual(second["transferred_bytes"], 0)
            self.assertTrue(session.finish())

    def test_refusals_and_original_command_ignored(self):
        env = {"PATH": "/usr/bin:/bin", "SSH_ORIGINAL_COMMAND": "rm -rf /"}
        proc = subprocess.run(self.command(), input=b"bad\n", capture_output=True, env=env)
        self.assertEqual(proc.stderr, b"C13_SOURCE_REFUSED\n")
        self.assertEqual(proc.returncode, 1)
        proc = subprocess.run(self.command(), input=b"HELLO " + b"a" * 32 +
                              b"\nDONE " + b"a" * 32 + b"\n", capture_output=True, env=env)
        self.assertEqual(proc.stdout, b"C13-READY " + b"a" * 32 + b"\n")
        self.assertEqual(proc.stderr, b"C13_SOURCE_REFUSED\n")
        os.chmod(self.config, 0o644)
        proc = subprocess.run(self.command(), input=b"", capture_output=True, env=env)
        self.assertEqual(proc.stderr, b"C13_SOURCE_REFUSED\n")
        self.assertEqual(proc.returncode, 1)

    def test_argv_and_invalid_identity(self):
        key = os.path.join(self.tmp.name, "key")
        with open(key, "wb") as out:
            out.write(b"private")
        os.chmod(key, 0o600)
        session = transport.SshSourceSession("u@host", forced_command=True, identity_file=key)
        argv = session.build_ssh_argv()
        self.assertEqual(argv[-2:], ["--", "u@host"])
        self.assertIn("-oIdentitiesOnly=yes", argv)
        self.assertIn("-oBatchMode=yes", argv)
        interactive = transport.SshSourceSession("host", remote_command="safe command")
        self.assertEqual(interactive.build_ssh_argv()[-1], "safe command")
        self.assertIn("-oBatchMode=no", interactive.build_ssh_argv())
        for target in ("-host", "host name", "a;evil"):
            with self.assertRaises(transport.TransportError):
                transport.SshSourceSession(target, forced_command=True)
        with self.assertRaises(transport.TransportError):
            transport.SshSourceSession("host")
        os.chmod(key, 0o644)
        with self.assertRaises(transport.TransportError) as caught:
            transport.SshSourceSession("host", forced_command=True, identity_file=key)
        self.assertEqual(caught.exception.code, "UNSAFE_IDENTITY_FILE")

    def test_stderr_refused(self):
        script = ("import sys\n"
                  "s=sys.stdin.buffer\n"
                  "o=sys.stdout.buffer\n"
                  "sid=s.readline().split()[1]\n"
                  "o.write(b'C13-READY '+sid+b'\\n');o.flush()\n"
                  "s.readline()\n"
                  "o.write(b'C13-DONE-OK '+sid+b'\\n');o.flush()\n"
                  "sys.stderr.write('warning')\n")

        def popen(argv, **kwargs):
            return subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", script], **kwargs)

        with transport.SshSourceSession("host", forced_command=True, popen_impl=popen) as session:
            session.ready()
            with self.assertRaises(transport.TransportError) as caught:
                session.finish()
            self.assertEqual(caught.exception.code, "SOURCE_STDERR_OR_EXIT")

    def test_prior_validation_and_ready_mapping(self):
        for mode, payload in (("full", b"{}"), ("bind", b'{"files":[{},{}]}'),
                              ("other", b"")):
            with self.assertRaises(ValueError):
                dispatch_ssh.parse_prior_payload(mode, payload)
        with mock.patch.object(transport.source, "plan_capture",
                               side_effect=transport.source.SourceError("SOURCE_EMPTY")):
            with self.assertRaises(transport.TransportError) as caught:
                transport.LocalSourceSession(self.root).ready()
            self.assertEqual(caught.exception.code, "SOURCE_EMPTY")

    def test_config_validation(self):
        registry = os.path.join(self.tmp.name, "registry.json")
        with open(registry, "w", encoding="utf-8") as out:
            json.dump({"terrariums": [{"id": "a", "camera_prefix": " cam ", "secret": 1}]}, out)
        os.chmod(registry, 0o600)
        configs = [
            {}, {"unknown": 1}, {"source_root": ""}, {"container_name": False},
            {"source_root": self.root, "max_files": True},
            {"source_root": self.root, "max_bytes": 0},
            {"source_root": self.root, "max_wall_seconds": 7201},
            {"source_root": self.root, "registry_path": 1},
        ]
        for value in configs:
            with open(self.config, "w", encoding="utf-8") as out:
                json.dump(value, out)
            with self.assertRaises(ValueError, msg=str(value)):
                dispatch_ssh.load_source_config(self.config)
        with open(self.config, "w", encoding="utf-8") as out:
            json.dump({"source_root": self.root, "registry_path": registry}, out)
        self.assertEqual(dispatch_ssh.load_source_config(self.config)["provenance"],
                         [{"id": "a", "camera_prefix": "cam"}])
        os.chmod(self.config, 0o644)
        with self.assertRaises(ValueError):
            dispatch_ssh.load_source_config(self.config)
        os.chmod(self.config, 0o600)
        os.chmod(self.tmp.name, 0o755)
        try:
            with self.assertRaises(ValueError):
                dispatch_ssh.load_source_config(self.config)
        finally:
            os.chmod(self.tmp.name, 0o700)
        with self.assertRaises(ValueError):
            dispatch_ssh.load_source_config("relative")

    def test_direct_session_and_invalid_commands(self):
        sid = "a" * 32
        start = f"HELLO {sid}\n".encode()
        done = f"DONE {sid}\n".encode()
        baseline = b'{"files":[]}'
        body = (start + b"PLAN full 0\n" +
                f"CMD full {'b' * 32} 0\n".encode() +
                f"CMD bind {'c' * 32} {len(baseline)}\n".encode() + baseline +
                f"CMD incremental {'d' * 32} {len(baseline)}\n".encode() + baseline + done)
        output = io.BytesIO()
        checks = []
        self.assertEqual(dispatch_ssh.serve_session(
            self.root, io.BytesIO(body), output, binding_check=lambda: checks.append(1)), 4)
        self.assertGreaterEqual(len(checks), 2)
        self.assertIn(b"C13-DONE-OK " + sid.encode(), output.getvalue())
        cases = (b"", b"NO x\n", start + done, start + b"WAT\n", start + b"PLAN full\n",
                 start + b"PLAN full -1\n", start + b"PLAN full 16777217\n",
                 start + b"PLAN bind 5\n{}", start + b"PLAN full 0\n" * 5)
        for body in cases:
            with self.assertRaises((ValueError, framing.FramingError)):
                dispatch_ssh.serve_session(self.root, io.BytesIO(body), io.BytesIO())
        with self.assertRaises((TimeoutError, transport.source.SourceError)):
            dispatch_ssh.serve_session(self.root, io.BytesIO(start), io.BytesIO(), wall_seconds=0)
        for result in (True, 0, None, -1, 100):
            stream = mock.Mock()
            stream.write.return_value = result
            with self.assertRaises(ValueError):
                dispatch_ssh._send(stream, b"x")

    def test_prior_branches(self):
        path = "2024/02/29/cam_20240229010203.jpg"
        item = {"path": path, "size": 1, "mtime_ns": 2, "sha256": "a" * 64}
        good = framing.canonical_json({"files": [item]})
        self.assertEqual(dispatch_ssh.parse_prior_payload("bind", good)[path]["size"], 1)
        invalid = [b"no", b"[]", b'{"files":{}}', b'{"files":[],"extra":1}',
                   framing.canonical_json({"files": [item, item]}),
                   framing.canonical_json({"files": [{**item, "size": True}]}),
                   framing.canonical_json({"files": [{**item, "size": -1}]}),
                   framing.canonical_json({"files": [{**item, "sha256": "x"}]}),
                   framing.canonical_json({"files": [{**item, "path": "bad"}]}),
                   framing.canonical_json({"files": [{"path": path}]})]
        for payload in invalid:
            with self.assertRaises(ValueError):
                dispatch_ssh.parse_prior_payload("bind", payload)

    def test_main_direct(self):
        stdout = mock.Mock(buffer=io.BytesIO())
        stdin = mock.Mock(buffer=io.BytesIO())
        stdout.fileno.return_value = 1
        stdout.isatty.return_value = False
        captured = []
        def serve(root, inp, out, **kwargs):
            captured.append((root, kwargs))
            if kwargs["binding_check"]:
                kwargs["binding_check"]()
        with (mock.patch.object(dispatch_ssh.sys, "stdin", stdin),
              mock.patch.object(dispatch_ssh.sys, "stdout", stdout),
              mock.patch.object(dispatch_ssh.signal, "signal"),
              mock.patch.object(dispatch_ssh.signal, "setitimer"),
              mock.patch.object(dispatch_ssh, "serve_session", side_effect=serve),
              mock.patch.object(dispatch_ssh.source, "resolve_docker_timelapse_root",
                                return_value=self.root),
              mock.patch.object(dispatch_ssh.os, "write") as write):
            self.assertEqual(dispatch_ssh.main(["--source-root", self.root]), 0)
            self.assertEqual(dispatch_ssh.main(["--forced-command", "--config", self.config]), 0)
            with open(self.config, "w", encoding="utf-8") as out:
                json.dump({"container_name": "example", "expected_root_sha256_prefix": "a" * 12}, out)
            self.assertEqual(dispatch_ssh.main(["--config", self.config]), 0)
            with open(self.config, "w", encoding="utf-8") as out:
                json.dump({"container_name": "example", "source_root": "/different",
                           "expected_root_sha256_prefix": "a" * 12}, out)
            self.assertEqual(dispatch_ssh.main(["--config", self.config]), 1)
            for args in ([], ["--forced-command", "--source-root", self.root],
                         ["--invalid"], ["--source-root", self.root, "--wall-seconds", "0"]):
                self.assertEqual(dispatch_ssh.main(args), 1)
            with mock.patch.object(dispatch_ssh.os, "geteuid", return_value=0):
                self.assertEqual(dispatch_ssh.main([]), 1)
            write.assert_called_with(2, b"C13_SOURCE_REFUSED\n")

    def test_local_errors_and_second_request(self):
        calls = []
        with transport.LocalSourceSession(self.root, binding_check=lambda: calls.append(1)) as session:
            self.assertTrue(session.ready())
            self.assertEqual(session.plan("full")["files"], 1)
            session.request("full", "a" * 32).read()
            session.request("full", "b" * 32).read()
            self.assertTrue(session.finish())
        self.assertTrue(calls)
        for error, code in ((transport.source.SourceError("SOURCE_EMPTY"), "SOURCE_EMPTY"),
                            (RuntimeError("fail"), "SOURCE_FAILED")):
            with mock.patch.object(transport.source, "capture_incremental", side_effect=error):
                with transport.LocalSourceSession(self.root) as session:
                    with self.assertRaises(framing.FramingError):
                        session.request("full", "a" * 32).read()
                    with self.assertRaises(transport.TransportError) as caught:
                        session.finish()
                    self.assertEqual(caught.exception.code, code)
        with mock.patch.object(transport.source, "plan_capture",
                               side_effect=transport.source.SourceError("SOURCE_CHANGED")):
            with self.assertRaises(transport.TransportError):
                transport.LocalSourceSession(self.root).plan("full")

    def test_ssh_validation_and_failures(self):
        for kwargs in ({"port": True}, {"port": 65536}, {"connect_timeout": 0},
                       {"connect_timeout": True}, {"host_key_alias": "-bad"},
                       {"host_key_alias": "bad name"}, {"deadline": float("nan")},
                       {"identity_file": "relative"}):
            with self.assertRaises(transport.TransportError):
                transport.SshSourceSession("host", forced_command=True, **kwargs)
        session = transport.SshSourceSession(
            "host", forced_command=True, port=22, host_key_alias="alias",
            known_hosts_file="/tmp/known", batch_mode=True, deadline=time.monotonic() + 60)
        argv = session.build_ssh_argv()
        self.assertIn("-oHostKeyAlias=alias", argv)
        self.assertIn("-oUserKnownHostsFile=/tmp/known", argv)
        self.assertEqual(argv[:2], ["/usr/bin/timeout", "--foreground"])
        self.assertIn("-oBatchMode=yes", argv)
        session.deadline = time.monotonic() - 1
        with self.assertRaises(transport.TransportError):
            session._check()
        session.deadline = None
        session.proc = mock.Mock(stdin=mock.Mock(), stdout=io.BytesIO(b"no newline"))
        session.proc.stdin.write.side_effect = OSError()
        with self.assertRaises(transport.TransportError):
            session._send(b"hello")
        with self.assertRaises(transport.TransportError):
            session._line(20)
        session._send = mock.Mock()
        for line in ("bad", dispatch_ssh.PLAN_OK_PREFIX + "{"):
            session._line = mock.Mock(return_value=line)
            with self.assertRaises(transport.TransportError):
                session.plan("full")
        session._line = mock.Mock(return_value="bad")
        with self.assertRaises(transport.TransportError):
            session.finish()

    def test_ssh_cleanup_and_bad_ready(self):
        process = mock.Mock()
        process.poll.return_value = None
        process.wait.side_effect = [subprocess.TimeoutExpired("ssh", 2), 0]
        session = transport.SshSourceSession("host", forced_command=True)
        session.proc = process
        session.__exit__(None, None, None)
        process.terminate.assert_called_once()
        process.kill.assert_called_once()
        proc = mock.Mock(stdin=io.BytesIO(), stdout=io.BytesIO(b"bad\n"), stderr=io.BytesIO())
        with transport.SshSourceSession("host", forced_command=True,
                                        popen_impl=lambda *a, **kw: proc) as session:
            proc.poll.return_value = 0
            with self.assertRaises(transport.TransportError):
                session.ready()

    def test_main_changed_binding_and_write_failure(self):
        with open(self.config, "w", encoding="utf-8") as out:
            json.dump({"container_name": "example", "expected_root_sha256_prefix": "a" * 12}, out)
        stdout = mock.Mock(buffer=io.BytesIO())
        stdout.fileno.return_value = 1
        stdout.isatty.return_value = False
        def serve(root, inp, out, **kwargs):
            kwargs["binding_check"]()
        with (mock.patch.object(dispatch_ssh.sys, "stdin", mock.Mock(buffer=io.BytesIO())),
              mock.patch.object(dispatch_ssh.sys, "stdout", stdout),
              mock.patch.object(dispatch_ssh.signal, "signal"),
              mock.patch.object(dispatch_ssh.signal, "setitimer"),
              mock.patch.object(dispatch_ssh, "serve_session", side_effect=serve),
              mock.patch.object(dispatch_ssh.source, "resolve_docker_timelapse_root",
                                side_effect=[self.root, "/different"]),
              mock.patch.object(dispatch_ssh.os, "write", side_effect=OSError)):
            self.assertEqual(dispatch_ssh.main(["--config", self.config]), 1)

    def test_stderr_read_error(self):
        proc = mock.Mock(stdin=io.BytesIO(), stdout=io.BytesIO(), stderr=mock.Mock())
        proc.stderr.read.side_effect = OSError()
        proc.poll.return_value = 0
        with transport.SshSourceSession("host", forced_command=True,
                                        popen_impl=lambda *a, **kw: proc) as session:
            proc.stdout = io.BytesIO((dispatch_ssh.READY_PREFIX + session.session_id + "\n").encode())
            self.assertTrue(session.ready())
            session.stderr_thread.join()
            self.assertTrue(session.stderr_seen)

    def test_dispatch_script_branches_and_done_without_binding(self):
        sid = "a" * 32
        command = f"HELLO {sid}\nPLAN full 0\nDONE {sid}\n".encode()
        self.assertEqual(dispatch_ssh.serve_session(self.root, io.BytesIO(command), io.BytesIO()), 1)
        runpy.run_path(SCRIPT, run_name="isolated_dispatch_test")
        with (mock.patch.object(os, "geteuid", return_value=0),
              mock.patch.object(os, "write"),
              mock.patch("sys.exit") as exit_mock):
            runpy.run_path(SCRIPT, run_name="__main__")
            exit_mock.assert_called_once_with(1)

    def test_transport_empty_cleanup(self):
        with transport.LocalSourceSession(self.root) as local:
            self.assertTrue(local.finish())
        with transport.SshSourceSession("host", forced_command=True):
            pass
        session = transport.SshSourceSession("host", forced_command=True)
        proc = mock.Mock(stdin=None, stdout=None, stderr=None)
        proc.poll.return_value = 0
        session.proc = proc
        session.__exit__(None, None, None)

    def test_config_pin_and_atime(self):
        digest = hashlib.sha256(self.root.encode()).hexdigest()
        for config in ({"container_name": "camera"},
                       {"source_root": self.root, "expected_root_sha256_prefix": digest[:11]}):
            with open(self.config, "w", encoding="utf-8") as out:
                json.dump(config, out)
            with self.assertRaises(ValueError):
                dispatch_ssh.load_source_config(self.config)
        with open(self.config, "w", encoding="utf-8") as out:
            json.dump({"source_root": self.root, "expected_root_sha256_prefix": digest[:12]}, out)
        real_fstat = os.fstat
        class AtimeOnly:
            def __init__(self, original):
                self.original = original
                self.st_atime_ns = original.st_atime_ns + 1

            def __getattr__(self, name):
                return getattr(self.original, name)
        def fstat(fd):
            st = real_fstat(fd)
            return AtimeOnly(st) if os.path.isfile(f"/proc/self/fd/{fd}") else st
        with mock.patch.object(dispatch_ssh.os, "fstat", side_effect=fstat):
            self.assertEqual(dispatch_ssh.load_source_config(self.config)["source_root"], self.root)
        stdout = mock.Mock(buffer=io.BytesIO())
        stdout.fileno.return_value = 1
        stdout.isatty.return_value = False
        with (mock.patch.object(dispatch_ssh.sys, "stdin", mock.Mock(buffer=io.BytesIO())),
              mock.patch.object(dispatch_ssh.sys, "stdout", stdout),
              mock.patch.object(dispatch_ssh.signal, "signal"),
              mock.patch.object(dispatch_ssh.signal, "setitimer"),
              mock.patch.object(dispatch_ssh, "serve_session"),
              mock.patch.object(dispatch_ssh.os, "write")):
            self.assertEqual(dispatch_ssh.main(["--config", self.config]), 0)
            with open(self.config, "w", encoding="utf-8") as out:
                json.dump({"source_root": self.root, "expected_root_sha256_prefix": "f" * 12}, out)
            self.assertEqual(dispatch_ssh.main(["--config", self.config]), 1)

    def test_local_deadline_and_cancel(self):
        for deadline in (True, float("inf"), "bad"):
            with self.assertRaises(transport.TransportError):
                transport.LocalSourceSession(self.root, deadline=deadline)
        session = transport.LocalSourceSession(self.root, deadline=time.monotonic() - 1)
        for call in (session.ready, lambda: session.plan("full"),
                     lambda: session.request("full", "a" * 32)):
            with self.assertRaises(transport.TransportError) as caught:
                call()
            self.assertEqual(caught.exception.code, "DEADLINE_EXCEEDED")
        frame = os.path.join(self.root, "2024/02/29/cam_20240229010203.jpg")
        with open(frame, "wb") as out:
            out.write(b"x" * 262144)
        session = transport.LocalSourceSession(self.root)
        session.request("full", "a" * 32)
        started = time.monotonic()
        session.__exit__(None, None, None)
        self.assertLess(time.monotonic() - started, 2.5)

    def test_plan_stall_deadline(self):
        release = threading.Event()
        self.addCleanup(release.set)
        def stall(*args, **kwargs):
            release.wait(5)
        session = transport.LocalSourceSession(self.root, deadline=time.monotonic() + 0.15)
        with mock.patch.object(transport.source, "plan_capture", side_effect=stall):
            started = time.monotonic()
            with self.assertRaises(transport.TransportError) as caught:
                session.plan("full")
            self.assertEqual(caught.exception.code, "DEADLINE_EXCEEDED")
            self.assertLess(time.monotonic() - started, 1.0)
        release.set()

    def test_request_stall_deadline_and_exit(self):
        release = threading.Event()
        self.addCleanup(release.set)
        def stall(*args, **kwargs):
            release.wait(5)
        with mock.patch.object(transport.source, "capture_incremental", side_effect=stall):
            started = time.monotonic()
            with self.assertRaises(transport.TransportError) as caught:
                with transport.LocalSourceSession(
                        self.root, deadline=time.monotonic() + 0.15) as session:
                    session.request("full", "a" * 32).read(16)
            self.assertEqual(caught.exception.code, "DEADLINE_EXCEEDED")
            self.assertLess(time.monotonic() - started, 1.0)
        release.set()

    def test_bounded_plan_success_error_and_pipe(self):
        deadline = time.monotonic() + 5
        with transport.LocalSourceSession(self.root, deadline=deadline) as session:
            self.assertTrue(session.ready())
            self.assertEqual(session.plan("full")["files"], 1)
            self.assertTrue(session.request("full", "a" * 32).read())
            self.assertTrue(session.finish())
        with mock.patch.object(transport.source, "plan_capture",
                               side_effect=transport.source.SourceError("SOURCE_EMPTY")):
            session = transport.LocalSourceSession(self.root, deadline=time.monotonic() + 5)
            with self.assertRaises(transport.TransportError) as caught:
                session.ready()
            self.assertEqual(caught.exception.code, "SOURCE_EMPTY")
        reader = mock.Mock()
        wrapped = transport._DeadlinePipeReader(reader, lambda: None, None, threading.Event())
        reader.read.return_value = b"data"
        self.assertEqual(wrapped.read(4), b"data")
        wrapped.close()
        reader.close.assert_called_once()

    def test_finish_stall_respects_deadline(self):
        release = threading.Event()
        self.addCleanup(release.set)
        with mock.patch.object(transport.source, "capture_incremental",
                               side_effect=lambda *a, **kw: release.wait(5)):
            session = transport.LocalSourceSession(self.root, deadline=time.monotonic() + 0.15)
            session.request("full", "a" * 32)
            start = time.monotonic()
            with self.assertRaises(transport.TransportError) as caught:
                session.finish()
            self.assertEqual(caught.exception.code, "DEADLINE_EXCEEDED")
            self.assertLess(time.monotonic() - start, 1.0)
        release.set()
