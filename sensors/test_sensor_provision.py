import base64
import builtins
import hashlib
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

from sensors.sensor_provision import _revision_bytes, _secret, main, provision

SECRET = base64.urlsafe_b64encode(b"s" * 32).decode().rstrip("=")


def assignment(number=1):
    config, calibration = f"cfg-{number}".encode(), f"cal-{number}".encode()
    return ({"producer_id": f"producer-{number}", "generation_id": f"generation-{number}",
             "terrarium_id": "terra", "label": f"Probe {number}",
             "config_revision_id": f"cfg-{number}", "calibration_revision_id": f"cal-{number}",
             "fence": 1, "config_revision_sha256": hashlib.sha256(config).hexdigest(),
             "calibration_revision_sha256": hashlib.sha256(calibration).hexdigest()}, config, calibration)


class Client:
    rows = [assignment()]

    def __init__(self, *args):
        self.args, self.acknowledged = args, []

    def fetch(self, exchange):
        self.fetch_id = exchange
        return [row[0] for row in self.rows]

    def is_provisioned(self, value, config, calibration):
        return False

    def acknowledge(self, exchange, value, config, calibration):
        self.acknowledged.append((exchange, value, config, calibration))


def environment(tmp_path):
    return {"SENSOR_NODE_ID": "node", "SENSOR_CREDENTIAL_ID": "credential",
            "SENSOR_CREDENTIAL_SECRET": SECRET, "SENSOR_SERVER_URL": "https://example.invalid",
            "SENSOR_PROVISIONING_STATE_PATH": str(tmp_path / "state")}


def revision_tree(tmp_path, rows):
    root = tmp_path / "revisions"
    (root / "config").mkdir(parents=True); (root / "calibration").mkdir()
    for value, config, calibration in rows:
        (root / "config" / f"{value['config_revision_id']}.json").write_bytes(config)
        (root / "calibration" / f"{value['calibration_revision_id']}.json").write_bytes(calibration)
    return root


def test_secret_and_revision_loader_are_exact_and_fail_closed(tmp_path):
    assert _secret(SECRET) == b"s" * 32
    with pytest.raises(ValueError):
        _secret("bad")
    value, config, calibration = assignment()
    root = revision_tree(tmp_path, [(value, config, calibration)])
    assert _revision_bytes(root, value) == (config, calibration)
    (root / "calibration" / "cal-1.json").unlink()
    with pytest.raises(ValueError, match="Exact revision bytes missing.*terra / Probe 1"):
        _revision_bytes(root, value)


def test_multi_assignment_uses_each_assignments_own_revision_bytes(tmp_path):
    rows = [assignment(1), assignment(2)]
    root = revision_tree(tmp_path, rows)
    clients, output = [], []
    class Multiple(Client):
        pass
    Multiple.rows = rows
    def factory(*args):
        client = Multiple(*args); clients.append(client); return client
    assert provision(environment(tmp_path), client_factory=factory, provisioning_id="fetch",
                     revisions_dir=root, output=output.append) == 0
    assert [(call[1]["label"], call[2], call[3]) for call in clients[0].acknowledged] == [
        ("Probe 1", b"cfg-1", b"cal-1"), ("Probe 2", b"cfg-2", b"cal-2")]
    assert output[-1].endswith("progress 2/2.")


def test_missing_assignment_bytes_fails_without_substitution(tmp_path):
    rows = [assignment(1), assignment(2)]
    root = revision_tree(tmp_path, rows[:1])
    class Multiple(Client):
        pass
    Multiple.rows = rows
    clients = []
    def factory(*args):
        client = Multiple(*args); clients.append(client); return client
    output = []
    assert provision(environment(tmp_path), client_factory=factory, revisions_dir=root,
                     output=output.append) == 1
    assert len(clients[0].acknowledged) == 1
    assert "Probe 2" in output[-1] and "missing" in output[-1]


def test_no_assignments_is_blocked_and_nonzero(tmp_path):
    class Empty(Client):
        rows = []
    output = []
    assert provision(environment(tmp_path), client_factory=Empty, revisions_dir=tmp_path,
                     output=output.append) == 1
    assert output == ["Provisioning failed: Node has no issued assignments; capture remains blocked until an assignment is issued."]


def test_rate_limit_paces_and_resume_skips_durable_assignments(tmp_path):
    rows = [assignment(number) for number in range(1, 17)]
    root = revision_tree(tmp_path, rows)
    clients, pauses, output = [], [], []
    class Full(Client):
        def is_provisioned(self, value, config, calibration):
            return value["producer_id"] in {"producer-1", "producer-2"}
    Full.rows = rows
    def factory(*args):
        client = Full(*args); clients.append(client); return client
    assert provision(environment(tmp_path), client_factory=factory, revisions_dir=root,
                     output=output.append, sleep=pauses.append) == 0
    assert len(clients[0].acknowledged) == 14
    assert pauses == [900]
    assert sum("Already provisioned" in line for line in output) == 2
    assert "rate limit reached" in " ".join(output)


@pytest.mark.parametrize("change,expected", [
    ({"SENSOR_NODE_ID": ""}, "missing configuration"),
    ({"SENSOR_CREDENTIAL_SECRET": "x" * 43}, "encoding"),
])
def test_configuration_failures_are_nonzero_and_secret_is_not_printed(tmp_path, change, expected):
    output = []
    values = {**environment(tmp_path), **change}
    assert provision(values, revisions_dir=tmp_path, output=output.append) == 1
    assert expected in output[0]
    assert values["SENSOR_CREDENTIAL_SECRET"] not in output[0]


def test_missing_revision_directory_and_client_error(tmp_path):
    output = []
    assert provision(environment(tmp_path), output=output.append) == 1
    assert "REVISIONS_DIR is required" in output[0]
    assert provision(environment(tmp_path), revisions_dir=tmp_path,
                     client_factory=lambda *_: (_ for _ in ()).throw(RuntimeError("client failed")),
                     output=output.append) == 1
    assert "client failed" in output[-1]


def test_environment_defaults_fresh_id_and_injected_reader(tmp_path):
    value, config, calibration = assignment()
    reads = []
    def reader(path):
        reads.append(path)
        return config if path.parent.name == "config" else calibration
    clients = []
    def factory(*args):
        client = Client(*args); clients.append(client); return client
    values = {**environment(tmp_path), "SENSOR_PROVISIONING_REVISIONS_DIR": str(tmp_path)}
    with patch("sensors.sensor_provision.os.environ", values), patch(
            "sensors.sensor_provision.uuid.uuid4", return_value=type("Id", (), {"hex": "fresh"})()):
        assert provision(client_factory=factory, read_bytes=reader) == 0
    assert clients[0].fetch_id == "fresh"
    assert len(reads) == 2


def test_main_and_flat_pi_import_are_covered():
    with patch("sensors.sensor_provision.provision", return_value=0) as call:
        assert main(["--provisioning-id", "p", "--revisions-dir", "r"]) == 0
        call.assert_called_once_with(provisioning_id="p", revisions_dir="r", staged=False)
    source = Path("sensors/sensor_provision.py").read_text(encoding="utf-8")
    namespace = {"__name__": "flat", "__file__": "sensors/sensor_provision.py"}
    with patch.object(sys, "path", ["sensors", *sys.path]):
        exec(compile(source, namespace["__file__"], "exec"), namespace)
    assert callable(namespace["main"])
    namespace = {"__name__": "__main__", "__file__": "sensors/sensor_provision.py"}
    with patch.object(sys, "argv", ["sensor_provision", "--help"]):
        with pytest.raises(SystemExit) as error:
            exec(compile(source, namespace["__file__"], "exec"), namespace)
    assert error.value.code == 0
