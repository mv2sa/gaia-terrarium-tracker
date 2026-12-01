"""Pi-local installer. Staged configuration and code are separate from sensor records."""

import argparse
import ast
import fcntl
import http.client
import json
import os
import pwd
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Optional
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ETC = Path("/etc/terrarium-sensors")
UNITS = Path("/etc/systemd/system")
PROC = Path("/proc")
SERVICES = {"sensor-daemon.service": "sensor_daemon.py", "sensor-api.service": "sensor_api.py"}
ROOT_UID = 0
DATA_VARIABLE = "TERRARIUM_SENSORS_DIR"
DROP_IN = "99-terrarium-install.conf"
SETTINGS = "pi-install.env"
PROPERTIES = (
    "LoadState", "ActiveState", "MainPID", "User", "WorkingDirectory", "ExecStart",
    "DropInPaths", "UnsetEnvironment", "NeedDaemonReload", "RuntimeDirectory",
    "ExecStop", "ExecStopPost", "EnvironmentFiles", "KillMode", "SendSIGKILL",
    "RefuseManualStop", "RefuseManualStart",
)


class Refused(Exception):
    """A fixed, operator-facing refusal with no machine-specific values."""


@dataclass(frozen=True)
class Service:
    user: str
    python: Path
    entry: Path
    cwd: Path
    data: Path
    pid: Optional[int] = None


def systemctl(*args):
    result = subprocess.run(
        ["/usr/bin/systemctl", *args], check=True, capture_output=True, text=True,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}, timeout=90,
    )
    return result.stdout


def service_properties(name):
    values = systemctl("show", "--no-pager", f"--property={','.join(PROPERTIES)}", name)
    return dict(line.split("=", 1) for line in values.splitlines() if "=" in line)


def absolute_path(value):
    # Keep systemd, EnvironmentFile, journal and /proc representations unambiguous.
    if not re.fullmatch(r"/[A-Za-z0-9._/ +@,-]+", str(value)):
        raise Refused("unsupported account or path syntax")
    path = Path(value)
    if ".." in path.parts or path == Path("/"):
        raise Refused("unsupported account or path syntax")
    return path


def legacy_default(entry):
    # Inspect only the exact legacy assignment. Never import the installed hardware runtime.
    source = ast.parse(entry.read_text(encoding="utf-8"))
    matches = [
        node.value for node in source.body
        if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == "BASE_DIR" for target in node.targets)
    ]
    if len(matches) == 1 and isinstance(matches[0], ast.Call):
        call = matches[0]
        if (
            ast.unparse(call.func) == "os.getenv" and not call.keywords and len(call.args) == 2
            and all(isinstance(arg, ast.Constant) and isinstance(arg.value, str) for arg in call.args)
            and call.args[0].value == DATA_VARIABLE
        ):
            return call.args[1].value
    raise Refused("existing service data root could not be established")


def verify_stop_policy(props):
    if any(props.get(key) for key in ("RuntimeDirectory", "ExecStop", "ExecStopPost")):
        raise Refused("existing service declares storage or commands managed on stop")
    if (
        props.get("KillMode") != "control-group" or props.get("SendSIGKILL") != "yes"
        or props.get("RefuseManualStop") != "no" or props.get("RefuseManualStart") != "no"
    ):
        raise Refused("installed unit does not allow a safe manual stop and restart")


def process_start_ticks(pid):
    try:
        fields = (PROC / str(pid) / "stat").read_text().rsplit(")", 1)[1].split()
    except FileNotFoundError:
        return None
    return int(fields[19])


def verify_retained_processes(directory, observed=None):
    try:
        retained = json.loads((directory / "stop-processes.json").read_bytes())
    except FileNotFoundError:
        return
    for pid, ticks in retained.items():
        if (observed is None or observed.get(pid) != ticks) and process_start_ticks(pid) == ticks:
            raise Refused("an earlier service process is still running outside the loaded units")


def stop_services(directory, names):
    witness = directory / "stop-processes.json"
    observed = {}
    for name in names:
        props = service_properties(name)
        verify_stop_policy(props)
        if props.get("LoadState") != "loaded" or props.get("NeedDaemonReload") != "no":
            raise Refused("service stop requires the current units to be loaded")
        pid = props.get("MainPID", "")
        if not pid.isdigit() or pid == "1":
            raise Refused("service stop could not determine the main process")
        if pid != "0":
            ticks = process_start_ticks(pid)
            if ticks is None:
                raise Refused("service process changed before stop")
            observed[pid] = ticks
    verify_retained_processes(directory, observed)

    atomic_write(witness, json.dumps(observed).encode(), 0o600, ROOT_UID, os.getegid())
    systemctl("stop", *names)
    for name in names:
        props = service_properties(name)
        if props.get("ActiveState") != "inactive" or props.get("MainPID") != "0":
            raise Refused("sensor unit did not settle after stop")
    if any(process_start_ticks(pid) == ticks for pid, ticks in observed.items()):
        raise Refused("a sensor process remained alive after stop")
    witness.unlink()
    sync_directory(directory)


def running_service(name, props):
    if (
        props.get("ActiveState") != "active" or props.get("NeedDaemonReload") != "no"
        or not props.get("MainPID", "").isdigit() or int(props["MainPID"]) <= 1
    ):
        raise Refused("both existing services must be active with their current units loaded")
    verify_stop_policy(props)
    entry_name = SERVICES[name]
    process = PROC / props["MainPID"]
    # A private root or mount namespace may expose another database and executable.
    if not (process / "root").samefile("/") or not (process / "ns/mnt").samefile(PROC / "self/ns/mnt"):
        raise Refused("existing service uses an unverified filesystem namespace")
    argv = (process / "cmdline").read_bytes().decode().rstrip("\0").split("\0")
    if (
        len(argv) != 2 or Path(argv[1]).name != entry_name
        or not props.get("ExecStart", "").startswith(f"{{ path={argv[0]} ; argv[]={argv[0]} {argv[1]} ;")
        or props["ExecStart"].count("argv[]=") != 1
    ):
        raise Refused("existing service launch command is unsupported or changed")
    python, entry = map(absolute_path, argv)
    cwd = absolute_path(props.get("WorkingDirectory", "/"))
    if (
        (process / "cwd").resolve(strict=True) != cwd.resolve(strict=True)
        or (process / "exe").resolve(strict=True) != python.resolve(strict=True)
    ):
        raise Refused("existing process paths do not match the loaded unit")
    user = props.get("User") or "root"
    uid_line = next(line for line in (process / "status").read_text().splitlines() if line.startswith("Uid:"))
    if int(uid_line.split()[2]) != pwd.getpwnam(user).pw_uid:
        raise Refused("existing service account does not match the loaded unit")
    if any(item.split("=", 1)[0] == DATA_VARIABLE for item in shlex.split(props.get("UnsetEnvironment", ""))):
        raise Refused("an existing unit removes the sensor data setting")
    managed_drop_in = UNITS / f"{name}.d" / DROP_IN
    for value in shlex.split(props.get("DropInPaths", "")):
        path = Path(value)
        if path.name >= DROP_IN and path != managed_drop_in:
            raise Refused("an existing drop-in could override the sensor data setting")
    env = (process / "environ").read_bytes().split(b"\0")
    prefix = DATA_VARIABLE.encode() + b"="
    roots = [os.fsdecode(item[len(prefix):]) for item in env if item.startswith(prefix)]
    if len(roots) > 1:
        raise Refused("existing process has conflicting sensor data settings")
    if not roots:
        # A deployed file modified after launch is not proof of the running fallback.
        ticks = process_start_ticks(props["MainPID"])
        if ticks is None:
            raise Refused("service process changed during data discovery")
        boot_time = next(float(line.split()[1]) for line in (PROC / "stat").read_text().splitlines()
                         if line.startswith("btime "))
        start = boot_time + ticks / os.sysconf("SC_CLK_TCK")
        if entry.stat().st_ctime > start:
            raise Refused("legacy service source changed since process launch")
    data = Path(roots[0] if roots else legacy_default(entry))
    return Service(user, python, entry, cwd, absolute_path(cwd / data), int(props["MainPID"]))


def discover(args):
    properties = {name: service_properties(name) for name in SERVICES}
    states = {props.get("LoadState") for props in properties.values()}
    if states == {"not-found"}:
        if any(
            props.get("ActiveState") != "inactive" or props.get("MainPID") != "0"
            or props.get("DropInPaths") or os.path.lexists(UNITS / name)
            for name, props in properties.items()
        ):
            raise Refused("fresh installation requires both service names to be fully inactive and absent")
        if not all((args.user, args.python, args.runtime_dir, args.data_dir)):
            raise Refused("fresh installation requires user, Python, runtime directory and data directory")
        if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_.-]*", args.user) or pwd.getpwnam(args.user).pw_uid == 0:
            raise Refused("fresh installation requires an existing non-root service account")
        python, cwd, data = map(absolute_path, (args.python, args.runtime_dir, args.data_dir))
        services = {name: Service(args.user, python, cwd / entry, cwd, data) for name, entry in SERVICES.items()}
        return True, services
    if states != {"loaded"} or any((args.user, args.python, args.runtime_dir, args.data_dir)):
        raise Refused("existing installation must have both units and use their effective settings")
    return False, {name: running_service(name, props) for name, props in properties.items()}


def checked_data(services):
    data_paths = {service.data for service in services.values()}
    if len(data_paths) != 1:
        raise Refused("daemon and API use different data roots")
    data = data_paths.pop()
    if not data.is_dir():
        raise Refused("configured data root is not a directory")
    return data


def database_identity(data):
    database = data / "data/sensor_log.db"
    fd = os.open(database, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or stream.read(16) != b"SQLite format 3\0":
            raise Refused("existing sensor database header is invalid")
        return [metadata.st_dev, metadata.st_ino]


def confirm_database(data, binding):
    if binding is not None and database_identity(data) != binding:
        raise Refused("original sensor database changed identity")


def unit_quote(value):
    return f'"{value}"'


def data_configuration(data):
    return {ETC / SETTINGS: f'{DATA_VARIABLE}="{data}"\n'.encode(),
            **{UNITS / f"{name}.d" / DROP_IN: f"[Service]\nEnvironmentFile={ETC / SETTINGS}\n".encode()
               for name in SERVICES}}


def configured_files(fresh, services, data):
    changes = data_configuration(data)
    for name, service in services.items():
        if not service.python.is_file() or not os.access(service.python, os.X_OK):
            raise Refused("configured Python executable is unavailable")
        if not service.cwd.is_dir() or not service.entry.parent.is_dir():
            raise Refused("configured runtime directory is unavailable")
        if fresh:
            template = (REPO / "sensors" / name).read_text()
            for key, value in {
                "PYTHON": unit_quote(service.python), "ENTRY": unit_quote(service.entry),
                "WORKING_DIRECTORY": service.cwd, "USER": service.user,
            }.items():
                template = template.replace(f"@{key}@", str(value))
            changes[UNITS / name] = template.encode()

    # Both packages are flat. Shared modules must also be present if the two entry scripts
    # have separate directories.
    runtime_dirs = {absolute_path(service.entry.parent.resolve(strict=True)) for service in services.values()}
    for entry in (REPO / "sensors/pi-runtime-files.txt").read_text().splitlines():
        source = REPO / entry
        for directory in runtime_dirs:
            changes[directory / source.name] = source.read_bytes()
    return changes


@contextmanager
def anchored_directory(path, create=False):
    """Pin the target directory without traversing user-controlled symlinks."""
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    fd = os.open(path.anchor, flags)
    try:
        for index, part in enumerate(path.parts[1:], start=1):
            if create and index == len(path.parts) - 1:
                try:
                    os.mkdir(part, mode=0o755, dir_fd=fd)
                except FileExistsError:
                    pass
            next_fd = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)


def atomic_write(path, content, mode, uid, gid, *, replacing=False):
    create_drop_in = path.parent.parent == UNITS and path.name == DROP_IN
    with anchored_directory(path.parent, create=create_drop_in) as directory:
        temporary = f".terrarium-install-{os.urandom(12).hex()}"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(temporary, flags, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fchown(stream.fileno(), uid, gid)
                os.fchmod(stream.fileno(), mode)
                if replacing and os.listxattr(stream.fileno()):
                    raise Refused("replacement inherited unsupported file attributes")
                os.fsync(stream.fileno())
            os.replace(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass


def read_target(path):
    with anchored_directory(path.parent) as directory:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            metadata = os.fstat(fd)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
                raise Refused("installation target is not a regular standalone file")
            return stream.read(), metadata, os.listxattr(fd)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def configuration_paths():
    return {ETC / SETTINGS, *(UNITS / f"{name}.d" / DROP_IN for name in SERVICES)}


def destination_metadata(parent):
    with anchored_directory(parent) as fd:
        if "system.posix_acl_default" in os.listxattr(fd):
            raise Refused("an installation directory has inherited extended permissions")
        return os.fstat(fd)


def snapshot(directory, changes, fresh, data=None, binding=None, services=None):
    records = []
    for path, desired in changes.items():
        try:
            content, metadata, attributes = read_target(path)
        except FileNotFoundError:
            metadata = None
        if metadata is not None:
            old = [stat.S_IMODE(metadata.st_mode), metadata.st_uid, metadata.st_gid]
        else:
            old = None
        parent = path.parent if path.parent.is_dir() else path.parent.parent
        owner = destination_metadata(parent)
        target_is_config = path.is_relative_to(ETC) or path.is_relative_to(UNITS)
        # Systemd must never consume configuration writable by a service account.
        if target_is_config and (owner.st_uid != ROOT_UID or owner.st_mode & 0o022 or parent.is_symlink()):
            raise Refused("installation configuration directory has unsafe ownership or permissions")
        new = [0o600 if path == ETC / SETTINGS else 0o644, owner.st_uid, owner.st_gid]
        if old is not None:
            if target_is_config and (old[1] != ROOT_UID or old[0] & 0o022):
                raise Refused("installation configuration file has unsafe ownership or permissions")
            new = old
        if old is not None and content == desired:
            continue
        if old is not None and attributes:
            raise Refused("an installation file has extended permissions or attributes")
        if old is not None and path.name in (SETTINGS, DROP_IN):
            raise Refused("installer-owned configuration includes unexpected local changes")
        number = len(records)
        if directory is not None and old is not None:
            atomic_write(directory / f"{number}.old", content, 0o600, ROOT_UID, os.getegid())
        if directory is not None:
            atomic_write(directory / f"{number}.new", desired, 0o600, ROOT_UID, os.getegid())
        records.append({"path": str(path), "old": old, "new": new})
    manifest = {"fresh": fresh, "records": records, "data": str(data), "database": binding,
                "services": {name: [item.user, str(item.python), str(item.entry), str(item.cwd), item.pid]
                             for name, item in (services or {}).items()}}
    if directory is not None:
        atomic_write(directory / "transaction.json", json.dumps(manifest).encode(), 0o600, ROOT_UID, os.getegid())
    return manifest


def install_files(directory, records, restore=False, keep_configuration=False):
    for retained in {directory, ETC / "pending", ETC / "previous"}:
        verify_retained_processes(retained)
    variant = "old" if restore else "new"
    for index, record in enumerate(records):
        path = Path(record["path"])
        if keep_configuration and path in configuration_paths():
            continue
        metadata = record[variant]
        if metadata is None:
            try:
                with anchored_directory(path.parent) as parent:
                    os.unlink(path.name, dir_fd=parent)
                    os.fsync(parent)
            except FileNotFoundError:
                pass
        else:
            content = (directory / f"{index}.{variant}").read_bytes()
            atomic_write(path, content, *metadata, replacing=record["old"] is not None)


def launch_identity(service):
    return service.user, service.python, service.entry, service.cwd


def verify_loaded_units(services, fresh, *, require_stopped=True):
    for name, service in services.items():
        props = service_properties(name)
        verify_stop_policy(props)
        expected_drop_in = str(UNITS / f"{name}.d" / DROP_IN)
        command = f"{{ path={service.python} ; argv[]={service.python} {service.entry} ;"
        if (
            props.get("LoadState") != "loaded" or props.get("NeedDaemonReload") != "no"
            or (require_stopped and (props.get("ActiveState") != "inactive" or props.get("MainPID") != "0"))
            or not props.get("EnvironmentFiles", "").endswith(f"{ETC / SETTINGS} (ignore_errors=no)")
            or any(item.split("=", 1)[0] == DATA_VARIABLE for item in shlex.split(props.get("UnsetEnvironment", "")))
            or not verified_drop_ins(props, expected_drop_in, fresh)
            or (props.get("User") or "root") != service.user or props.get("WorkingDirectory") != str(service.cwd)
            or not props.get("ExecStart", "").startswith(command)
            or props["ExecStart"].count("argv[]=") != 1
        ):
            raise Refused("effective loaded unit differs from the staged configuration")


def verified_drop_ins(props, expected, fresh):
    drop_ins = shlex.split(props.get("DropInPaths", ""))
    if fresh:
        return drop_ins == [expected]
    return expected in drop_ins and all(
        item == expected or Path(item).name < DROP_IN for item in drop_ins
    )


def start_services(fresh, services):
    systemctl("daemon-reload")
    verify_loaded_units(services, fresh)
    if fresh:
        systemctl("enable", *SERVICES)
    systemctl("start", *SERVICES)
    for name in SERVICES:
        systemctl("is-active", name)



def verify_started(data, since_ns, services, timeout=30):
    deadline = time.monotonic() + timeout
    while True:
        channel_file = data / "data/detected_channels.json"
        try:
            ready = channel_file.stat().st_mtime_ns >= since_ns
        except FileNotFoundError:
            ready = False
        if ready:
            connection = http.client.HTTPConnection("127.0.0.1", 8080, timeout=1)
            try:
                connection.request("GET", "/api/sensors/health?terrarium=gaia-install-check")
                response = connection.getresponse()
                ready = response.status == 200
            except (OSError, http.client.HTTPException):
                ready = False
            finally:
                connection.close()
        if ready:
            for name, expected in services.items():
                current = running_service(name, service_properties(name))
                if current.pid == expected.pid or current.data != data or launch_identity(current) != launch_identity(expected):
                    raise Refused("started sensor processes do not match the staged installation")
            return
        if time.monotonic() >= deadline:
            raise Refused("sensor discovery or local API readiness did not return after restart")
        time.sleep(0.5)


def validate_rollback_targets(directory, records):
    for index, record in enumerate(records):
        path = Path(record["path"])
        if record["old"] is not None:
            destination_metadata(path.parent)
        try:
            content, metadata, attributes = read_target(path)
        except FileNotFoundError:
            if record["old"] is None:
                continue
            raise Refused("rollback target was removed outside the installer") from None
        current = [stat.S_IMODE(metadata.st_mode), metadata.st_uid, metadata.st_gid]
        if record["old"] is not None and attributes:
            raise Refused("rollback target has new extended permissions or attributes")
        if any(
            current == record[variant] and content == (directory / f"{index}.{variant}").read_bytes()
            for variant in ("old", "new")
        ):
            continue
        raise Refused("rollback target was changed outside the installer")

def verify_missing_units(services):
    for name in services:
        props = service_properties(name)
        if (
            props.get("LoadState") != "not-found"
            or props.get("ActiveState") != "inactive" or props.get("MainPID") != "0"
        ):
            raise Refused("a missing unit could not be verified inactive")


def rollback(directory, manifest):
    fresh = manifest["fresh"]
    if directory != ETC / "previous":
        verify_retained_processes(ETC / "previous")
    validate_rollback_targets(directory, manifest["records"])
    if fresh:
        # A partial fresh install may not have loaded either unit.
        installed = [name for name in SERVICES if (UNITS / name).is_file()]
        missing = SERVICES.keys() - set(installed)
        if not installed:
            verify_retained_processes(directory)
        verify_missing_units(missing)
        if installed:
            systemctl("daemon-reload")
            verify_missing_units(missing)
            stop_services(directory, installed)
            systemctl("disable", *installed)
    else:
        data = absolute_path(manifest["data"])
        binding = manifest["database"]
        if not binding:
            raise Refused("rollback has no retained original database identity")
        confirm_database(data, binding)
        snapshot(None, data_configuration(data), False)
        services = {name: Service(user, Path(python), Path(entry), Path(cwd), data, pid)
                    for name, (user, python, entry, cwd, pid) in manifest["services"].items()}
        # Keep the explicit data pin even when the old environment file has changed.
        for path, content in data_configuration(data).items():
            try:
                retained, _, _ = read_target(path)
            except FileNotFoundError:
                atomic_write(path, content, 0o600 if path == ETC / SETTINGS else 0o644, ROOT_UID, os.getegid())
            else:
                if retained != content:
                    raise Refused("retained data configuration differs from the rollback binding")
        # Load pending unit edits and verify the entire restart contract before interrupting acquisition.
        systemctl("daemon-reload")
        verify_loaded_units(services, False, require_stopped=False)
        confirm_database(data, binding)
        stop_services(directory, SERVICES)
        confirm_database(data, binding)
    install_files(directory, manifest["records"], restore=True, keep_configuration=not fresh)
    if fresh:
        systemctl("daemon-reload")
    else:
        since_ns = time.time_ns()
        start_services(False, services)
        verify_started(data, since_ns, services)
        confirm_database(data, binding)


def execute(args):
    if os.geteuid() != ROOT_UID:
        raise Refused("run the Pi installer with root privileges")
    if args.rollback:
        if any((args.user, args.python, args.runtime_dir, args.data_dir)):
            raise Refused("rollback takes no new installation settings")
        with locked_state():
            directory = ETC / "pending"
            if not directory.is_dir():
                directory = ETC / "previous"
            if not directory.is_dir():
                raise Refused("no retained rollback is available")
            manifest = json.loads((directory / "transaction.json").read_bytes())
            rollback(directory, manifest)
            directory.rename(tempfile.mkdtemp(prefix="rolled-back-", dir=ETC))
            sync_directory(ETC)
        print("Pi service and code rollback completed.")
        return

    fresh, services = discover(args)
    data = checked_data(services)
    binding = None if fresh else database_identity(data)
    changes = configured_files(fresh, services, data)
    if not args.apply:
        snapshot(None, changes, fresh)
        print("Pi installation preflight passed.")
        return

    with locked_state():
        apply_changes(args, fresh, services, data, binding, changes)


@contextmanager
def locked_state():
    ETC.mkdir(mode=0o700, exist_ok=True)
    info = ETC.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != ROOT_UID or info.st_mode & 0o022:
        raise Refused("installation state directory has unsafe ownership or permissions")
    fd = os.open(ETC / "install.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refused("another Pi install or rollback is running") from error
        yield
    finally:
        os.close(fd)


def apply_changes(args, fresh, services, data, binding, changes):
    directory = ETC / "pending"
    previous = ETC / "previous"
    if directory.exists():
        raise Refused("an interrupted Pi installation requires rollback")
    verify_retained_processes(previous)
    with tempfile.TemporaryDirectory(prefix="stage-", dir=ETC) as scratch:
        staged = Path(scratch) / "transaction"
        staged.mkdir(mode=0o700)
        manifest = snapshot(staged, changes, fresh, data, binding, services)
        if not manifest["records"]:
            print("Pi services are already configured with these files.")
            return
        if discover(args) != (fresh, services) or checked_data(services) != data:
            raise Refused("existing Pi settings changed during preflight")
        confirm_database(data, binding)
        staged.rename(directory)
        sync_directory(ETC)
    try:
        if not fresh:
            stop_services(directory, SERVICES)
            confirm_database(data, binding)
        install_files(directory, manifest["records"])
        since_ns = time.time_ns()
        start_services(fresh, services)
        verify_started(data, since_ns, services)
        confirm_database(data, binding)
    except (Refused, OSError, ValueError, KeyError, StopIteration, subprocess.SubprocessError) as error:
        try:
            rollback(directory, manifest)
        except (Refused, OSError, subprocess.SubprocessError) as rollback_error:
            raise Refused("upgrade and automatic rollback failed; retained transaction requires recovery") from rollback_error
        directory.rename(tempfile.mkdtemp(prefix="rolled-back-", dir=ETC))
        sync_directory(ETC)
        raise Refused("installation failed; previous service configuration was restored") from error
    if previous.exists():
        previous.rename(tempfile.mkdtemp(prefix="superseded-", dir=ETC))
    directory.rename(previous)
    sync_directory(ETC)
    print("Pi sensor installation completed. Verify fresh acquisition and history.")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Preflight, install or roll back the Pi sensor services.")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", action="store_true", help="apply the verified configuration and runtime")
    action.add_argument("--rollback", action="store_true", help="restore prior code and units; retain all sensor data")
    parser.add_argument("--user")
    parser.add_argument("--python")
    parser.add_argument("--runtime-dir")
    parser.add_argument("--data-dir")
    try:
        execute(parser.parse_args(argv))
    except Refused as error:
        print(f"Pi installation refused: {error}.", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, StopIteration, SyntaxError, subprocess.SubprocessError):
        print("Pi installation refused: required system settings or files could not be verified.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
