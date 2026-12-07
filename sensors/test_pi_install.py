"""Exercise the Pi installer on isolated systemd/process and on-disk fixtures."""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from sensors import pi_install


@pytest.fixture
def hub(monkeypatch, tmp_path):
    root = tmp_path / "host"
    root.mkdir(mode=0o755)
    runtime = root / "flat runtime"
    runtime.mkdir()
    data = root / "original data"
    data.mkdir()
    units = root / "units"
    units.mkdir(mode=0o755)
    proc = root / "proc"
    proc.mkdir()
    (proc / "self/ns").mkdir(parents=True)
    namespace = proc / "self/ns/mnt"
    namespace.touch()
    (proc / "stat").write_text(f"btime {int(time.time())}\n")
    state = root / "installation"
    python = Path(sys.executable).absolute()
    states = {}
    calls = []
    stopped = False
    lingering = set()
    actual_uid = os.getuid()
    monkeypatch.setattr(pi_install, "ROOT_UID", actual_uid)
    monkeypatch.setattr(pi_install, "ETC", state)
    monkeypatch.setattr(pi_install, "UNITS", units)
    monkeypatch.setattr(pi_install, "PROC", proc)
    monkeypatch.setattr(pi_install.pwd, "getpwnam", lambda _: SimpleNamespace(pw_uid=12345))

    def systemctl(*args):
        nonlocal stopped
        calls.append(args)
        if args[0] in ("stop", "start"):
            stopped = args[0] == "stop"
        if args[0] == "show":
            name = args[-1]
            values = dict(states.get(name, {
                "LoadState": "not-found", "ActiveState": "inactive", "MainPID": "0",
            }))
            values = {"KillMode": "control-group", "SendSIGKILL": "yes",
                      "RefuseManualStop": "no", "RefuseManualStart": "no", **values}
            unit = units / name
            drop_in = units / f"{name}.d" / pi_install.DROP_IN
            if drop_in.exists():
                values.setdefault("DropInPaths", str(drop_in))
                values.setdefault("EnvironmentFiles", f"{state / pi_install.SETTINGS} (ignore_errors=no)")
            if unit.is_file() and name not in states:
                entry = runtime / pi_install.SERVICES[name]
                user = next(line.split("=", 1)[1] for line in unit.read_text().splitlines()
                            if line.startswith("User="))
                values.update(LoadState="loaded", NeedDaemonReload="no", User=user,
                              WorkingDirectory=str(runtime),
                              ExecStart=f"{{ path={python} ; argv[]={python} {entry} ; ignore_errors=no ; }}")
            if stopped:
                values.update(ActiveState="inactive", MainPID="0")
            return "\n".join(f"{key}={value}" for key, value in values.items())
        return ""

    monkeypatch.setattr(pi_install, "systemctl", systemctl)
    monkeypatch.setattr(pi_install, "verify_started", lambda *_: None)
    process_ticks = pi_install.process_start_ticks
    monkeypatch.setattr(pi_install, "process_start_ticks",
                        lambda pid: None if stopped and str(pid) not in lingering else process_ticks(pid))


    def legacy(*, explicit=True, database=True):
        for pid, (name, entry_file) in enumerate(pi_install.SERVICES.items(), start=300):
            entry = runtime / entry_file
            entry.write_text(f'BASE_DIR = os.getenv("TERRARIUM_SENSORS_DIR", {str(data)!r})\n')
            process = proc / str(pid)
            process.mkdir()
            (process / "root").symlink_to("/")
            (process / "ns").mkdir()
            (process / "ns/mnt").symlink_to(namespace)
            (process / "stat").write_text(f"{pid} (python) S " + "0 " * 18 + str(10 * os.sysconf("SC_CLK_TCK")))
            (process / "cwd").symlink_to(runtime)
            (process / "exe").symlink_to(python)
            (process / "cmdline").write_text(f"{python}\0{entry}\0")
            env = b"SECRET=fixture-only-never-print\0"
            if explicit and pid == 300:
                env += f"TERRARIUM_SENSORS_DIR={data}\0".encode()
            (process / "environ").write_bytes(env)
            (process / "status").write_text("Uid:\t12345\t12345\t12345\t12345\n")
            (units / name).write_text("[Service]\n# Fixture's local unit and customization\n")
            states[name] = {
                "LoadState": "loaded", "ActiveState": "active", "NeedDaemonReload": "no",
                "MainPID": str(pid), "User": "sensoruser",
                "WorkingDirectory": str(runtime),
                "ExecStart": f"{{ path={python} ; argv[]={python} {entry} ; ignore_errors=no ; }}",
            }
        (data / "data").mkdir()
        (data / "config").mkdir()
        (data / "data/provisioning").mkdir()
        (data / "data/provisioning/retained.json").write_text("{}")
        (data / "config/calibration.json").write_text('{"example":{"probe":{"temp_offset_c":1}}}')
        (data / "config/sensor_map.json").write_text('{"0":{"terrarium":"example","label":"probe"}}')
        if database:
            with sqlite3.connect(data / "data/sensor_log.db") as conn:
                conn.execute(
                    "CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, timestamp TEXT, "
                    "terrarium TEXT, label TEXT, temp_c REAL, humidity_pct REAL, heater_active INTEGER)"
                )
                conn.execute(
                    "INSERT INTO sensor_samples VALUES (1,'2026-01-01T00:00:00','example','probe',20,50,0)"
                )

    return SimpleNamespace(
        root=root, runtime=runtime, data=data, units=units, state=state, proc=proc, states=states,
        calls=calls, python=python, legacy=legacy, systemctl=systemctl, lingering=lingering,
    )


def test_upgrade_append_and_rollback_in_place(hub):
    hub.legacy()
    database = hub.data / "data/sensor_log.db"
    inode = database.stat().st_ino
    originals = {
        path: path.read_bytes() for path in (*hub.units.glob("*.service"), *hub.data.glob("config/*.json"),
                                            *hub.data.glob("data/provisioning/*.json"))
    }
    before = hub.runtime.joinpath("sensor_daemon.py").read_bytes()
    assert pi_install.main([]) == 0
    assert not hub.state.exists()
    assert all(call[0] == "show" for call in hub.calls)
    assert pi_install.main(["--apply"]) == 0
    assert all(path.read_bytes() == content for path, content in originals.items())
    assignment = (hub.state / pi_install.SETTINGS).read_text().strip().split("=", 1)[1].strip('"')
    assert assignment == str(hub.data)
    for name in pi_install.SERVICES:
        assert str(hub.state / pi_install.SETTINGS) in (
            hub.units / f"{name}.d" / pi_install.DROP_IN
        ).read_text()
    script = """
import sys
from pathlib import Path
from types import ModuleType
sys.path.insert(0, str(Path.cwd()))
for name in ('board', 'busio', 'adafruit_sht31d', 'adafruit_tca9548a'):
    sys.modules[name] = ModuleType(name)
import sensor_daemon as daemon
import sensor_api as api
from fastapi.testclient import TestClient
assert daemon.DB_PATH == api.DB_PATH
daemon.init_db()
daemon.persist_terrarium_readings(
    '2026-01-01T01:00:00', 'example', {'probe': {'temp_c': 21, 'humidity_pct': 51}},
    False, snapshot={},
)
client = TestClient(api.app)
result = client.get('/api/sensors/history', params={
    'terrarium': 'example', 'start': '2026-01-01T00:00:00', 'end': '2026-01-02T00:00:00',
})
assert result.status_code == 200, result.text
assert [item['probes']['probe']['temp_c'] for item in result.json()] == [20, 21]
assert client.get('/api/sensors/latest', params={'terrarium': 'example'}).status_code == 200
"""
    subprocess.run(
        [sys.executable, "-I", "-c", script], cwd=hub.runtime, check=True, timeout=45,
        env={"PATH": os.environ["PATH"], "TERRARIUM_SENSORS_DIR": assignment, "TZ": "UTC"},
    )
    assert database.stat().st_ino == inode
    assert not (hub.runtime / "data").exists()
    # Emulate the new commands restarting with the now-explicit setting, for idempotent reapply.
    (hub.proc / "301/environ").write_bytes(f"TERRARIUM_SENSORS_DIR={assignment}\0".encode())
    stop_count = sum(call[0] == "stop" for call in hub.calls)
    assert pi_install.main(["--apply"]) == 0
    assert sum(call[0] == "stop" for call in hub.calls) == stop_count
    assert pi_install.main(["--rollback"]) == 0
    assert hub.runtime.joinpath("sensor_daemon.py").read_bytes() == before
    assert (hub.state / pi_install.SETTINGS).read_text() == f'TERRARIUM_SENSORS_DIR="{hub.data}"\n'
    assert all(path.read_bytes() == content for path, content in originals.items())
    with sqlite3.connect(database) as conn:
        assert conn.execute("SELECT temp_c FROM sensor_samples ORDER BY timestamp").fetchall() == [(20,), (21,)]
    assert database.stat().st_ino == inode


@pytest.mark.parametrize("failure", ["different-root", "missing-db", "stopped", "unknown-default", "override"])
def test_upgrade_refuses_before_service_changes(hub, capsys, failure):
    hub.legacy(database=failure != "missing-db")
    if failure == "different-root":
        other = hub.root / "other"
        other.mkdir()
        (hub.proc / "301/environ").write_bytes(f"TERRARIUM_SENSORS_DIR={other}\0".encode())
    elif failure == "stopped":
        hub.states["sensor-api.service"]["ActiveState"] = "failed"
    elif failure == "unknown-default":
        (hub.runtime / "sensor_api.py").write_text("BASE_DIR = arbitrary_call()")
    elif failure == "override":
        hub.states["sensor-api.service"]["UnsetEnvironment"] = "TERRARIUM_SENSORS_DIR"
    assert pi_install.main(["--apply"]) == 1
    error = capsys.readouterr().err
    assert "Pi installation refused" in error
    assert str(hub.root) not in error
    assert "fixture-only" not in error
    assert all(call[0] == "show" for call in hub.calls)
    assert not hub.state.exists()


def test_partial_start_failure_restores_previous_files(hub, monkeypatch, capsys):
    hub.legacy(explicit=False)
    before = (hub.runtime / "sensor_api.py").read_bytes()
    failed = False

    def systemctl(*args):
        nonlocal failed
        if args[0] == "start" and not failed:
            failed = True
            raise subprocess.CalledProcessError(1, ["private-command"], stderr="fixture-only")
        return hub.systemctl(*args)

    monkeypatch.setattr(pi_install, "systemctl", systemctl)
    assert pi_install.main(["--apply"]) == 1
    assert "previous service configuration was restored" in capsys.readouterr().err
    assert (hub.runtime / "sensor_api.py").read_bytes() == before
    assert not (hub.state / "pending").exists()


def test_fresh_install_renders_local_paths(hub):
    args = ["--user", "fixturekeeper", "--python", str(hub.python),
            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data)]
    assert pi_install.main(args) == 0
    assert not hub.state.exists()
    assert pi_install.main([*args, "--apply"]) == 0
    for name, entry in pi_install.SERVICES.items():
        unit = (hub.units / name).read_text()
        assert "User=fixturekeeper\n" in unit
        assert f"WorkingDirectory={hub.runtime}\n" in unit
        assert f'ExecStart="{hub.python}" "{hub.runtime / entry}"\n' in unit
        assert (hub.runtime / entry).is_file()
    assert (hub.state / "pi-install.env").read_text() == f'TERRARIUM_SENSORS_DIR="{hub.data}"\n'
    assert ("enable", *pi_install.SERVICES) in hub.calls
    assert pi_install.main(["--rollback"]) == 0
    assert ("disable", *pi_install.SERVICES) in hub.calls
    assert not list(hub.units.glob("*.service"))
    assert hub.data.is_dir()


def test_missing_data_setting_fails_before_io(tmp_path):
    result = subprocess.run(
        [sys.executable, "-c", "import sensors.sensor_api"], cwd=pi_install.REPO,
        env={"PATH": os.environ["PATH"], "PYTHONDONTWRITEBYTECODE": "1"}, text=True,
        capture_output=True, check=False, timeout=30,
    )
    assert result.returncode == 78, result.stderr
    assert "TERRARIUM_SENSORS_DIR is required." in result.stderr
    assert not list(tmp_path.iterdir())


def test_rollback_keeps_unrecognized_local_edits(hub, capsys):
    hub.legacy(explicit=False)
    assert pi_install.main(["--apply"]) == 0
    entry = hub.runtime / "sensor_daemon.py"
    entry.write_text("# changed locally after install\n")
    hub.calls.clear()
    assert pi_install.main(["--rollback"]) == 1
    assert not hub.calls
    assert "changed outside the installer" in capsys.readouterr().err
    assert entry.read_text() == "# changed locally after install\n"


def test_recover_interrupted_fresh_install_before_units_exist(hub):
    with pi_install.locked_state():
        pending = hub.state / "pending"
        pending.mkdir(mode=0o700)
        pi_install.snapshot(pending, {
            hub.units / "sensor-api.service": b"new unit",
            hub.runtime / "sensor_api.py": b"new code",
        }, True)
    assert pi_install.main(["--rollback"]) == 0
    assert {call[-1] for call in hub.calls if call[0] == "show"} == set(pi_install.SERVICES)
    assert [call for call in hub.calls if call[0] != "show"] == [("daemon-reload",)]
    assert not pending.exists()


def test_verify_start_waits_for_discovery_and_local_api(monkeypatch, tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    (data / "detected_channels.json").write_text("[0]")
    requested = []

    class Connection:
        def __init__(self, host, port, timeout):
            assert (host, port, timeout) == ("127.0.0.1", 8080, 1)

        def request(self, method, path):
            requested.append((method, path))

        def getresponse(self):
            return SimpleNamespace(status=200)

        def close(self):
            pass

    health = pi_install.verify_started
    monkeypatch.setattr(pi_install.http.client, "HTTPConnection", Connection)
    monkeypatch.setattr(pi_install, "service_properties", lambda _: {})
    monkeypatch.setattr(pi_install, "running_service", lambda *_: SimpleNamespace(
        pid=2, data=tmp_path, entry=Path("/sensor_api.py"), user="fixturekeeper",
        python=Path("/python"), cwd=tmp_path,
    ))
    services = {"sensor-api.service": SimpleNamespace(
        pid=1, entry=Path("/sensor_api.py"), user="fixturekeeper", python=Path("/python"), cwd=tmp_path,
    )}
    health(tmp_path, 0, services, timeout=0)
    assert requested == [("GET", "/api/sensors/health?terrarium=gaia-install-check")]
    with pytest.raises(pi_install.Refused, match="readiness did not return"):
        health(tmp_path, time.time_ns() + 10**9, services, timeout=0)
    services["sensor-api.service"].pid = 2
    with pytest.raises(pi_install.Refused, match="staged installation"):
        health(tmp_path, 0, services, timeout=0)


def test_fresh_refuses_a_running_instance_without_a_loaded_unit(hub, capsys):
    hub.states["sensor-daemon.service"] = {
        "LoadState": "not-found", "ActiveState": "active", "MainPID": "300",
    }
    args = ["--user", "fixturekeeper", "--python", str(hub.python),
            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data), "--apply"]
    assert pi_install.main(args) == 1
    assert "fully inactive and absent" in capsys.readouterr().err
    assert all(call[0] == "show" for call in hub.calls)
    assert not hub.state.exists()


def test_upgrade_refuses_to_discard_runtime_file_attributes(hub, capsys):
    hub.legacy()
    entry = hub.runtime / "sensor_daemon.py"
    os.setxattr(entry, "user.terrarium-test", b"retain")
    assert pi_install.main(["--apply"]) == 1
    assert "extended permissions or attributes" in capsys.readouterr().err
    assert os.getxattr(entry, "user.terrarium-test") == b"retain"
    assert all(call[0] == "show" for call in hub.calls)

def test_runtime_directory_refused_before_stop(hub, capsys):
    hub.legacy()
    hub.states["sensor-daemon.service"]["RuntimeDirectory"] = "sensor-state"
    assert pi_install.main(["--apply"]) == 1
    assert "managed on stop" in capsys.readouterr().err
    assert all(call[0] == "show" for call in hub.calls)


def test_database_replacement_on_stop_prevents_restart(hub, monkeypatch, capsys):
    hub.legacy()
    database = hub.data / "data/sensor_log.db"

    def stop_replaces_database(*args):
        result = hub.systemctl(*args)
        if args[0] == "stop":
            displaced = database.with_suffix(".displaced")
            database.rename(displaced)
            database.write_bytes(displaced.read_bytes())
        return result

    monkeypatch.setattr(pi_install, "systemctl", stop_replaces_database)
    assert pi_install.main(["--apply"]) == 1
    assert "retained transaction requires recovery" in capsys.readouterr().err
    assert not any(call[0] == "start" for call in hub.calls)
    assert (hub.state / "pending/transaction.json").is_file()


def test_rollback_pins_data_despite_authority_file_drift(hub, monkeypatch):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    (hub.state / "sensor-authority.env").write_text("TERRARIUM_SENSORS_DIR=/other/data\n")
    verified = []

    def verify(data, _, services):
        assert data == hub.data
        assert set(services) == set(pi_install.SERVICES)
        for name in services:
            pin = hub.units / f"{name}.d" / pi_install.DROP_IN
            assert str(hub.state / pi_install.SETTINGS) in pin.read_text()
        verified.append(data)

    monkeypatch.setattr(pi_install, "verify_started", verify)
    assert pi_install.main(["--rollback"]) == 0
    assert verified == [hub.data]
    assert (hub.state / "sensor-authority.env").read_text().endswith("=/other/data\n")


def test_fresh_override_refused_after_reload_before_start(hub, monkeypatch, capsys):
    def override(*args):
        result = hub.systemctl(*args)
        if args[0] == "show" and (hub.units / args[-1]).exists():
            return result.replace("User=fixturekeeper", "User=unexpected")
        return result
    monkeypatch.setattr(pi_install, "systemctl", override)
    assert pi_install.main(["--user", "fixturekeeper", "--python", str(hub.python),
                            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data), "--apply"]) == 1
    assert "previous service configuration was restored" in capsys.readouterr().err
    assert not any(call[0] in ("start", "enable") for call in hub.calls)


def test_read_only_preflight_refuses_inherited_acl(hub, monkeypatch, capsys):
    hub.legacy()
    real_list = os.listxattr
    inode = hub.runtime.stat().st_ino

    def list_xattr(fd):
        if os.fstat(fd).st_ino == inode:
            return ["system.posix_acl_default"]
        return real_list(fd)

    monkeypatch.setattr(pi_install.os, "listxattr", list_xattr)
    assert pi_install.main([]) == 1
    assert "inherited extended permissions" in capsys.readouterr().err
    assert not hub.state.exists()
    assert all(call[0] == "show" for call in hub.calls)

def test_fresh_rollback_checks_loaded_stop_policy_before_stopping(hub, monkeypatch, capsys):
    assert pi_install.main(["--user", "fixturekeeper", "--python", str(hub.python),
                            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data), "--apply"]) == 0
    hub.calls.clear()

    def managed_storage(*args):
        result = hub.systemctl(*args)
        if args[0] == "show" and args[-1] == "sensor-api.service":
            return result + "\nRuntimeDirectory=fixture-state"
        return result

    monkeypatch.setattr(pi_install, "systemctl", managed_storage)
    assert pi_install.main(["--rollback"]) == 1
    assert "managed on stop" in capsys.readouterr().err
    assert hub.calls[0] == ("daemon-reload",)
    assert not any(call[0] in ("stop", "disable") for call in hub.calls)
    assert (hub.units / "sensor-daemon.service").is_file()


def test_rollback_replacement_directory_acl_refused_before_stop(hub, monkeypatch, capsys):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    real_list = os.listxattr
    inode = hub.runtime.stat().st_ino
    hub.calls.clear()

    def list_xattr(fd):
        return ["system.posix_acl_default"] if os.fstat(fd).st_ino == inode else real_list(fd)

    monkeypatch.setattr(pi_install.os, "listxattr", list_xattr)
    assert pi_install.main(["--rollback"]) == 1
    assert "inherited extended permissions" in capsys.readouterr().err
    assert not hub.calls
    assert (hub.state / "previous/transaction.json").is_file()

@pytest.mark.parametrize("pending", [False, True])
def test_upgrade_rollback_refuses_incompatible_unit_before_stopping(hub, monkeypatch, capsys, pending):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    entry = hub.runtime / "sensor_daemon.py"
    installed = entry.read_bytes()
    daemon = hub.states["sensor-daemon.service"]
    if not pending:
        daemon["UnsetEnvironment"] = "TERRARIUM_SENSORS_DIR"

    def load_pending(*args):
        result = hub.systemctl(*args)
        if pending and args[0] == "daemon-reload":
            daemon["WorkingDirectory"] = str(hub.root)
        return result

    hub.calls.clear()
    monkeypatch.setattr(pi_install, "systemctl", load_pending)
    assert pi_install.main(["--rollback"]) == 1
    assert "effective loaded unit differs" in capsys.readouterr().err
    assert hub.calls[0] == ("daemon-reload",)
    assert not any(call[0] in ("stop", "start") for call in hub.calls)
    assert entry.read_bytes() == installed
    assert (hub.state / "previous/transaction.json").is_file()

@pytest.mark.parametrize(("key", "unsafe"), [("KillMode", "none"), ("RefuseManualStop", "yes"),
                                             ("SendSIGKILL", "no"), ("RefuseManualStart", "yes")])
def test_upgrade_rollback_refuses_pending_unsafe_stop_policy(hub, monkeypatch, capsys, key, unsafe):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    active_code = (hub.runtime / "sensor_daemon.py").read_bytes()
    hub.calls.clear()

    def load_pending(*args):
        result = hub.systemctl(*args)
        if args[0] == "daemon-reload":
            hub.states["sensor-api.service"][key] = unsafe
        return result

    monkeypatch.setattr(pi_install, "systemctl", load_pending)
    assert pi_install.main(["--rollback"]) == 1
    assert "safe manual stop and restart" in capsys.readouterr().err
    assert not any(call[0] in ("stop", "start") for call in hub.calls)
    assert (hub.runtime / "sensor_daemon.py").read_bytes() == active_code


def test_rollback_keeps_code_and_refuses_retry_while_old_process_survives(hub, capsys):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    active_code = (hub.runtime / "sensor_daemon.py").read_bytes()
    hub.lingering.add("300")
    hub.calls.clear()
    assert pi_install.main(["--rollback"]) == 1
    assert "remained alive after stop" in capsys.readouterr().err
    assert (hub.state / "previous/stop-processes.json").is_file()
    assert (hub.runtime / "sensor_daemon.py").read_bytes() == active_code
    assert not any(call[0] == "start" for call in hub.calls)
    hub.calls.clear()
    assert pi_install.main(["--rollback"]) == 1
    assert "earlier service process is still running" in capsys.readouterr().err
    assert not any(call[0] in ("stop", "start") for call in hub.calls)
    hub.lingering.clear()
    assert pi_install.main(["--rollback"]) == 0

def test_apply_refuses_old_rollback_witness_even_with_new_unit_processes(hub, capsys):
    hub.legacy()
    assert pi_install.main(["--apply"]) == 0
    witness = hub.state / "previous/stop-processes.json"
    hub.lingering.add("300")
    assert pi_install.main(["--rollback"]) == 1
    for offset, name in enumerate(pi_install.SERVICES):
        shutil.copytree(hub.proc / str(300 + offset), hub.proc / str(400 + offset), symlinks=True)
        hub.states[name]["MainPID"] = str(400 + offset)
        (hub.proc / str(400 + offset) / "environ").write_bytes(
            f"TERRARIUM_SENSORS_DIR={hub.data}\0".encode()
        )
    hub.systemctl("start", *pi_install.SERVICES)
    entry = hub.runtime / "sensor_daemon.py"
    changed = entry.read_bytes() + b"\n# fixture requests replacement\n"
    entry.write_bytes(changed)
    hub.calls.clear()

    assert pi_install.main(["--apply"]) == 1
    assert "earlier service process is still running" in capsys.readouterr().err
    assert all(call[0] == "show" for call in hub.calls)
    assert entry.read_bytes() == changed
    assert witness.is_file()
    assert not (hub.state / "pending").exists()


def test_fresh_rollback_refuses_witness_with_no_units_to_stop(hub, monkeypatch, capsys):
    assert pi_install.main(["--user", "fixturekeeper", "--python", str(hub.python),
                            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data), "--apply"]) == 0
    witness = hub.state / "previous/stop-processes.json"
    witness.write_text(json.dumps({"300": 500}))
    monkeypatch.setattr(pi_install, "process_start_ticks", lambda pid: 500 if pid == "300" else None)
    for name in pi_install.SERVICES:
        (hub.units / name).unlink()
    entry = hub.runtime / "sensor_daemon.py"
    before = entry.read_bytes()
    hub.calls.clear()

    assert pi_install.main(["--rollback"]) == 1
    assert "earlier service process is still running" in capsys.readouterr().err
    assert not hub.calls
    assert entry.read_bytes() == before
    assert witness.is_file()

@pytest.mark.parametrize(("active", "pid", "remove_both"), [
    ("active", "300", True),
    ("active", "0", False),
    ("unknown", "0", True),
])
def test_fresh_rollback_refuses_missing_unit_unless_inactivity_is_verified(
    hub, capsys, active, pid, remove_both
):
    assert pi_install.main(["--user", "fixturekeeper", "--python", str(hub.python),
                            "--runtime-dir", str(hub.runtime), "--data-dir", str(hub.data), "--apply"]) == 0
    missing = "sensor-api.service"
    (hub.units / missing).unlink()
    if remove_both:
        (hub.units / "sensor-daemon.service").unlink()
    hub.states[missing] = {"LoadState": "not-found", "ActiveState": active, "MainPID": pid}
    entry = hub.runtime / "sensor_daemon.py"
    before = entry.read_bytes()
    retained = hub.state / "previous"
    assert not (retained / "stop-processes.json").exists()
    hub.calls.clear()

    assert pi_install.main(["--rollback"]) == 1
    assert "missing unit could not be verified inactive" in capsys.readouterr().err
    assert all(call[0] == "show" for call in hub.calls)
    assert entry.read_bytes() == before
    assert (retained / "transaction.json").is_file()
