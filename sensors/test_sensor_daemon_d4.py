"""Focused D4 daemon integration tests.

Shared daemon setup and the isolated path fixture come from the pre-D4 sensor tests.
"""

import base64
import hashlib
import logging
import os
import sys
import tempfile
from unittest.mock import MagicMock, patch

import pytest

# Do not import the broad sensor test module: its mutable hardware mocks can leak side effects.
_board = MagicMock()
_busio = MagicMock()
_sht31d = MagicMock()
_tca9548a = MagicMock()
sys.modules["board"] = _board
sys.modules["busio"] = _busio
sys.modules["adafruit_sht31d"] = _sht31d
sys.modules["adafruit_tca9548a"] = _tca9548a
import sensors.sensor_daemon as daemon


def _sensor(temp=22.0, hum=55.0):
    sensor = MagicMock()
    sensor.temperature = temp
    sensor.relative_humidity = hum
    return sensor


@pytest.fixture(autouse=True)
def _isolated_hardware(monkeypatch):
    """Bind the production module to D4-owned mocks for each test, then restore it."""
    monkeypatch.setattr(daemon, "board", _board)
    monkeypatch.setattr(daemon, "busio", _busio)
    monkeypatch.setattr(daemon, "adafruit_sht31d", _sht31d)
    monkeypatch.setattr(daemon, "adafruit_tca9548a", _tca9548a)
    _sht31d.SHT31D.side_effect = None
    yield
    _sht31d.SHT31D.side_effect = None


@pytest.fixture
def temp_env(monkeypatch):
    """Isolate every on-disk path and mutable daemon singleton used by D4 tests."""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmpdir:
        paths = {
            "DB_PATH": os.path.join(tmpdir, "sensor_log.db"),
            "CALIBRATION_PATH": os.path.join(tmpdir, "calibration.json"),
            "LATEST_PATH_TEMPLATE": os.path.join(tmpdir, "latest_reading_{}.json"),
            "SENSOR_MAP_PATH": os.path.join(tmpdir, "sensor_map.json"),
            "DETECTED_CHANNELS_PATH": os.path.join(tmpdir, "detected_channels.json"),
            "PROVISIONING_STATE_PATH": os.path.join(tmpdir, "provisioning"),
        }
        os.makedirs(paths["PROVISIONING_STATE_PATH"])
        for name, value in paths.items():
            monkeypatch.setattr(daemon, name, value, raising=False)
        monkeypatch.setattr(daemon, "OUTBOX_QUOTA_BYTES", 2 * 1024 * 1024)
        monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
        monkeypatch.setattr(daemon, "OUTBOX_STORE", None)
        monkeypatch.setattr(daemon, "start_outbox_sender", lambda: None)
        monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", daemon._provisioned_assignment)
        monkeypatch.setenv("SENSOR_PROVISIONING_STATE_PATH", paths["PROVISIONING_STATE_PATH"])
        monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", base64.urlsafe_b64encode(bytes(32)).decode().rstrip("="))
        monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "credential")
        monkeypatch.setenv("SENSOR_NODE_ID", "node")
        yield {"tmpdir": tmpdir, "db_path": paths["DB_PATH"], "cal_path": paths["CALIBRATION_PATH"],
               "latest_template": paths["LATEST_PATH_TEMPLATE"], "map_path": paths["SENSOR_MAP_PATH"],
               "detected_path": paths["DETECTED_CHANNELS_PATH"]}


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_starts_config_sync_before_sender_and_acquisition(mock_i2c_cls, temp_env, monkeypatch):
    mock_i2c_cls.return_value.scan.return_value = []
    order = []
    monkeypatch.setattr(daemon, "start_config_sync", lambda: order.append("config"))
    monkeypatch.setattr(daemon, "start_outbox_sender", lambda: order.append("outbox"))
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: {0: _sensor(20.0, 50.0)})
    monkeypatch.setattr(daemon, "seed_sensor_map_if_missing", lambda *_: None)
    def stop_acquisition():
        daemon.running = False
        return {}
    monkeypatch.setattr(daemon, "load_calibration", stop_acquisition)
    daemon.running = True
    daemon.main()
    assert order == ["config", "outbox"]


def test_config_sync_passes_publication_flag_and_recreates_closes_each_cycle(monkeypatch):
    connections = []
    workers = []
    class Connection:
        def close(self): self.closed = True
    class Worker:
        def __init__(self, store, client, *, sync_enabled):
            workers.append((store, client, sync_enabled))
        def run_once(self):
            daemon.running = False
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: "client")
    monkeypatch.setattr(daemon, "connection_factory", None, raising=False)
    monkeypatch.setenv("SENSOR_CONFIG_SYNC_ENABLED", "1")
    monkeypatch.setattr(daemon, "TransitionStore", lambda connection: "store")
    daemon.run_config_sync(sleep=lambda _: None, worker_factory=Worker,
                           connection_factory=lambda _: connections.append(Connection()) or connections[-1])
    assert workers == [("store", "client", True)]
    assert connections[0].closed is True


def test_config_sync_default_off_still_reconciles_and_transient_client_retries(monkeypatch):
    calls = []
    class Worker:
        def __init__(self, store, client, *, sync_enabled): calls.append(sync_enabled)
        def run_once(self): daemon.running = False
    clients = iter([None, "client"])
    pauses = []
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.delenv("SENSOR_CONFIG_SYNC_ENABLED", raising=False)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: next(clients))
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: "store")
    daemon.run_config_sync(sleep=lambda seconds: pauses.append(seconds), worker_factory=Worker,
                           connection_factory=lambda _: MagicMock())
    assert calls == [False]
    assert pauses == [daemon.CONFIG_SYNC_INTERVAL_SECONDS, daemon.CONFIG_SYNC_INTERVAL_SECONDS]


def test_start_config_sync_uses_exact_daemon_thread_contract(monkeypatch):
    thread = MagicMock()
    factory = MagicMock(return_value=thread)
    assert daemon.start_config_sync(thread_factory=factory) is thread
    factory.assert_called_once_with(target=daemon.run_config_sync, name="sensor-config-sync", daemon=True)
    thread.start.assert_called_once_with()


def test_outbox_scheduler_receives_sealed_and_active_pairs_once(monkeypatch, tmp_path):
    sealed = {"producer_id": "old-p", "generation_id": "old-g", "fence": 2,
              "terrarium_id": "primary", "label": "Top", "final_sequence": 4}
    active = {"producer_id": "new-p", "generation_id": "new-g", "fence": 3,
              "terrarium_id": "primary", "label": "Top"}
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = [(active, b"c", b"a")]
    scheduler = MagicMock(run_cycle=MagicMock(return_value=[]))
    makers = []
    def sender(*args, **kwargs):
        makers.append((args[5], kwargs)); return MagicMock()
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True)
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: [sealed]))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    daemon.run_outbox_sender(sleep=lambda _: setattr(daemon, "running", False),
                             sender_factory=sender, scheduler_factory=lambda store: scheduler)
    assert [(x["producer_id"], x["generation_id"]) for x, _ in makers] == [("old-p", "old-g"), ("new-p", "new-g")]
    assert scheduler.run_cycle.call_args.args[0][0][0] == "sealed:old-p:old-g"
    assert scheduler.run_cycle.call_args.args[1][0][0] == "active:new-p:new-g"
    scheduler.run_cycle.assert_called_once()


def test_outbox_scheduler_active_only_does_not_require_sealed(monkeypatch):
    assignment = {"producer_id": "p", "generation_id": "g", "fence": 1,
                  "terrarium_id": "primary", "label": "Top"}
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = [(assignment, b"c", b"a")]
    client.strict_provisioned_assignments.return_value = [(assignment, b"c", b"a")]
    client.staged_assignments.return_value = []
    client.is_provisioned.return_value = True
    scheduler = MagicMock(run_cycle=MagicMock(return_value=[]))
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True)
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: []))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    daemon.run_outbox_sender(sleep=lambda _: setattr(daemon, "running", False), scheduler_factory=lambda _: scheduler)
    scheduler.run_cycle.assert_called_once()
    assert scheduler.run_cycle.call_args.args[0] == []


def test_outbox_scheduler_hostile_result_is_critical(monkeypatch):
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = []
    scheduler = MagicMock(run_cycle=MagicMock(return_value=[("active:p:g", False, daemon.HostileAckError("bad"))]))
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True); monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: []))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    with patch.object(daemon.logging, "critical") as critical:
        daemon.run_outbox_sender(sleep=lambda _: setattr(daemon, "running", False), scheduler_factory=lambda _: scheduler)
    critical.assert_called_once()


def test_hostile_ack_stops_all_delivery_loudly(monkeypatch, temp_env):
    client = MagicMock()
    assignment = {"producer_id": "p", "generation_id": "g", "fence": 1,
                  "terrarium_id": "primary", "label": "Top",
                  "config_revision_id": "cfg", "config_revision_sha256": hashlib.sha256(b"c").hexdigest(),
                  "calibration_revision_id": "cal", "calibration_revision_sha256": hashlib.sha256(b"a").hexdigest()}
    client.provisioned_assignments.return_value = [(assignment, b"c", b"a")]
    client.strict_provisioned_assignments.return_value = [(assignment, b"c", b"a")]
    client.staged_assignments.return_value = []
    client.is_provisioned.return_value = True
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    daemon.init_db()
    monkeypatch.setattr(daemon, "_outbox_store", lambda: "store")
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True)
    monkeypatch.setattr(daemon, "running", True)
    sender = MagicMock(send_once=MagicMock(side_effect=daemon.HostileAckError("forged")))
    factory = MagicMock(return_value=sender)
    with patch.object(daemon.logging, "critical") as critical:
        daemon.run_outbox_sender(sender_factory=factory,
                                 sleep=lambda _seconds: setattr(daemon, "running", False))
    factory.assert_called_once()
    sender.send_once.assert_called_once_with()
    critical.assert_called_once()
    assert "ACTION REQUIRED" in critical.call_args.args[0]


def test_outbox_scheduler_ordinary_result_failure_logs_and_completes(monkeypatch, caplog):
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = []
    scheduler = MagicMock(run_cycle=MagicMock(return_value=[("active:p:g", False, RuntimeError("temporary"))]))
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True); monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: []))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    with caplog.at_level(logging.ERROR):
        daemon.run_outbox_sender(sleep=lambda _: setattr(daemon, "running", False), scheduler_factory=lambda _: scheduler)
    assert "attempt failed" in caplog.text


def test_outbox_scheduler_run_failure_retries(monkeypatch, caplog):
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = []
    calls = []
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True); monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: []))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    def scheduler(_):
        calls.append(True)
        return MagicMock(run_cycle=(lambda *_: (_ for _ in ()).throw(RuntimeError("run"))) if len(calls) == 1 else (lambda *_: []))
    def pause(_):
        if len(calls) >= 2: daemon.running = False
    with caplog.at_level(logging.ERROR):
        daemon.run_outbox_sender(sleep=pause, scheduler_factory=scheduler)
    assert len(calls) == 2
    assert "cycle failed" in caplog.text


def test_outbox_sender_closes_sealed_db_when_accessor_fails(monkeypatch):
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = []
    connection = MagicMock()
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True); monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "sqlite3", MagicMock(connect=lambda _: connection))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(
        sealed_assignment_envelopes=MagicMock(side_effect=ValueError("corrupt"))))
    daemon.run_outbox_sender(sleep=lambda _: setattr(daemon, "running", False), scheduler_factory=MagicMock())
    assert connection.close.call_count >= 2


def test_config_sync_startup_failure_is_critical_return(monkeypatch):
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: "client")
    with patch.object(daemon.logging, "critical") as critical:
        daemon.run_config_sync(sleep=MagicMock(), worker_factory=MagicMock(side_effect=RuntimeError("schema")),
                               connection_factory=lambda _: MagicMock())
    critical.assert_called_once()


def test_config_sync_run_once_failure_retries(monkeypatch, caplog):
    calls = []
    class Worker:
        def __init__(self, *_args, **_kwargs): pass
        def run_once(self):
            calls.append(True)
            if len(calls) == 1: raise RuntimeError("temporary")
            daemon.running = False
    monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: "client")
    with caplog.at_level(logging.ERROR):
        daemon.run_config_sync(sleep=lambda _: None, worker_factory=Worker,
                               connection_factory=lambda _: MagicMock(),)
    assert len(calls) == 2
    assert "cycle failed" in caplog.text


def test_outbox_scheduler_constructor_failure_retries_and_closes(monkeypatch, caplog):
    client = MagicMock(base_url="url", credential_id="cred", node_id="node", secret=b"s",
                       active_signer_id="signer", active_signer_secret=b"ss")
    client.provisioned_assignments.return_value = []
    attempts, closes = [], []
    class Connection:
        def close(self): closes.append(True)
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", True); monkeypatch.setattr(daemon, "running", True)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    monkeypatch.setattr(daemon, "_outbox_store", lambda: MagicMock())
    monkeypatch.setattr(daemon, "sqlite3", MagicMock(connect=lambda _: Connection()))
    monkeypatch.setattr(daemon, "TransitionStore", lambda _: MagicMock(sealed_assignment_envelopes=lambda: []))
    monkeypatch.setattr(daemon, "_mapping_active", lambda: False)
    def scheduler(_):
        attempts.append(True)
        if len(attempts) == 1: raise RuntimeError("constructor")
        return MagicMock(run_cycle=lambda *_: [])
    def pause(_):
        if len(attempts) >= 2: daemon.running = False
    with caplog.at_level(logging.ERROR):
        daemon.run_outbox_sender(sleep=pause, scheduler_factory=scheduler)
    assert len(attempts) == 2
    assert closes
    assert "cycle failed" in caplog.text
def test_active_signer_env_keeps_transport_and_selects_new_signer(monkeypatch, tmp_path):
    primary = base64.urlsafe_b64encode(b"p" * 32).decode().rstrip("=")
    active = base64.urlsafe_b64encode(b"a" * 32).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "old")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", primary)
    monkeypatch.setenv("SENSOR_ACTIVE_SIGNER_ID", "new")
    monkeypatch.setenv("SENSOR_ACTIVE_SIGNER_SECRET", active)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "PROVISIONING_STATE_PATH", str(tmp_path))
    client = daemon._provisioning_client()
    assert client.credential_id == "old" and client.secret == b"p" * 32
    assert client.active_signer_id == "new" and client.active_signer_secret == b"a" * 32
    assert client.keyring == {"old": b"p" * 32, "new": b"a" * 32}


def test_default_active_signer_is_transport_credential(monkeypatch, tmp_path):
    secret = base64.urlsafe_b64encode(b"p" * 32).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", secret)
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "old")
    monkeypatch.delenv("SENSOR_ACTIVE_SIGNER_ID", raising=False)
    monkeypatch.delenv("SENSOR_ACTIVE_SIGNER_SECRET", raising=False)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "PROVISIONING_STATE_PATH", str(tmp_path))
    client = daemon._provisioning_client()
    assert (client.active_signer_id, client.active_signer_secret) == ("old", b"p" * 32)


@pytest.mark.parametrize("env", [
    {"SENSOR_ACTIVE_SIGNER_ID": "new"},
    {"SENSOR_ACTIVE_SIGNER_SECRET": "a" * 43},
    {"SENSOR_ACTIVE_SIGNER_ID": "old", "SENSOR_ACTIVE_SIGNER_SECRET": base64.urlsafe_b64encode(b"a" * 32).decode().rstrip("=")},
])
def test_invalid_active_signer_env_fails_closed(monkeypatch, tmp_path, env):
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", base64.urlsafe_b64encode(b"p" * 32).decode().rstrip("="))
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "old")
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "PROVISIONING_STATE_PATH", str(tmp_path))
    for key, value in env.items(): monkeypatch.setenv(key, value)
    assert daemon._provisioning_client() is None
