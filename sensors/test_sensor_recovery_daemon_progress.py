"""Prove the real Pi acquisition/control loop progresses during recovery transport stalls.

This is a private-copy test with synthetic I2C/SHT31 adapters. It does not connect to
physical hardware, actuate an enclosure heat source, or claim a live-Pi rollout.
"""

from __future__ import annotations

import http.client
import json
import os
import queue
import sqlite3
import sys
import tempfile
import threading
import time
import types
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import pytest

# sensor_daemon creates its default log directory at import time. Point that import-time
# side effect at a private temp directory; each test then injects its own DB/config paths.
_import_root = tempfile.TemporaryDirectory(prefix="gate6b-daemon-import-")

_board = types.ModuleType("board")
_board.SCL = object()
_board.SDA = object()
_busio = types.ModuleType("busio")
_sht31d = types.ModuleType("adafruit_sht31d")
_tca9548a = types.ModuleType("adafruit_tca9548a")
_hardware_names = ("board", "busio", "adafruit_sht31d", "adafruit_tca9548a")
_previous_hardware = {name: sys.modules.get(name) for name in _hardware_names}
_previous_sensors_dir = os.environ.get("TERRARIUM_SENSORS_DIR")
try:
    os.environ["TERRARIUM_SENSORS_DIR"] = _import_root.name
    sys.modules.update(
        board=_board,
        busio=_busio,
        adafruit_sht31d=_sht31d,
        adafruit_tca9548a=_tca9548a,
    )

    from sensors import sensor_daemon as daemon  # noqa: E402
    from sensors.sensor_mapping import active_assignment  # noqa: E402
    from sensors.sensor_recovery_pi import REPLAY_ROUTE, RecoveryPiConfig, RecoveryPiManager  # noqa: E402
    from sensors.sensor_recovery_protocol import (  # noqa: E402
        RecoveryProtocolError,
        sign_recovery_envelope,
    )
    from sensors.sensor_transition_store import TransitionStore  # noqa: E402
    from sensors.test_sensor_recovery_pi_helpers import (  # noqa: E402
        OPTS,
        activation_ack,
        authorization,
        init_real_schema,
        owner_b,
        signed_pair,
        seed_real_active,
    )
    from sensors.test_sensor_recovery_pi_replay import _r1_ack_response  # noqa: E402
    from sensors.test_sensor_recovery_protocol_fixtures import TEST_KEY, make_test_p  # noqa: E402
finally:
    for _name, _module in _previous_hardware.items():
        if _module is None:
            sys.modules.pop(_name, None)
        else:
            sys.modules[_name] = _module
    if _previous_sensors_dir is None:
        os.environ.pop("TERRARIUM_SENSORS_DIR", None)
    else:
        os.environ["TERRARIUM_SENSORS_DIR"] = _previous_sensors_dir


# Bounded test-harness wait ceilings for ext4 fsync and parallel CI load;
# passing runs synchronize on events/queues immediately without sleeping.
SQLITE_LOCK_TIMEOUT_SECONDS = 15
WAIT_TIMEOUT_SECONDS = 20.0
SYNC_WAIT_TIMEOUT_SECONDS = 20
THREAD_JOIN_TIMEOUT_SECONDS = 20


@pytest.fixture(autouse=True)
def _isolated_daemon_hardware(monkeypatch: pytest.MonkeyPatch) -> None:
    """Use this module's synthetic adapters regardless of sensor-suite collection order."""
    monkeypatch.setattr(daemon, "board", _board)
    monkeypatch.setattr(daemon, "busio", _busio)
    monkeypatch.setattr(daemon, "adafruit_sht31d", _sht31d)
    monkeypatch.setattr(daemon, "adafruit_tca9548a", _tca9548a)
    monkeypatch.setattr(daemon, "running", False)


class _SimulatedClock:
    def __init__(self) -> None:
        # Daemon.main() calls astimezone(); seed the simulated wall clock in local time.
        self.value = datetime(2026, 10, 4, 12, 27).astimezone()
        self.lock = threading.Lock()

    def now(self) -> datetime:
        with self.lock:
            return self.value

    def advance(self, seconds: int) -> None:
        with self.lock:
            self.value += timedelta(seconds=seconds)


class _SyntheticProbe:
    """SHT31 interface adapter: actual daemon reads and heater writes are observable."""

    def __init__(self, clock: _SimulatedClock, trace: list[tuple[str, object]]) -> None:
        self._clock = clock
        self._trace = trace
        self._heater = False

    @property
    def temperature(self) -> float:
        self._trace.append(("temperature-read", self._clock.now().isoformat()))
        return 24.25

    @property
    def relative_humidity(self) -> float:
        self._trace.append(("humidity-read", self._clock.now().isoformat()))
        return 61.5

    @property
    def heater(self) -> bool:
        return self._heater

    @heater.setter
    def heater(self, enabled: bool) -> None:
        self._heater = enabled
        self._trace.append(("heater-write", (enabled, self._clock.now().isoformat())))


class _SyntheticI2C:
    def scan(self) -> list[int]:
        return [0x70]


class _SyntheticMux:
    def __getitem__(self, channel: int) -> int:
        return channel


def _worker_manager(db_path: Path, credential_dir: Path) -> RecoveryPiManager:
    # Each transport worker opens its own SQLite connection in its own thread.
    return RecoveryPiManager(
        sqlite3.connect(db_path, timeout=SQLITE_LOCK_TIMEOUT_SECONDS),
        RecoveryPiConfig(enabled=True, credential_dir=credential_dir, isolated_loopback=True),
        clock=lambda: 1_700_000_000.2,
    )


def _wait_until(description: str, predicate, timeout: float = WAIT_TIMEOUT_SECONDS) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    pytest.fail(f"timed out waiting for {description}")


def _db_counts(db_path: Path) -> tuple[int, int, int, int]:
    with sqlite3.connect(db_path, timeout=SQLITE_LOCK_TIMEOUT_SECONDS) as conn:
        samples = conn.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()[0]
        outbox = conn.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0]
        heater_markers = conn.execute(
            "SELECT COUNT(*) FROM sensor_samples WHERE heater_active=1 AND label=''"
        ).fetchone()[0]
        live_samples = conn.execute(
            "SELECT COUNT(*) FROM sensor_samples WHERE label='temp'"
        ).fetchone()[0]
    return samples, outbox, heater_markers, live_samples


def _install_loopback_http_server(
    b_fields: dict,
    entered: threading.Event,
    release: threading.Event,
    *,
    corrupt_first_ack: bool,
) -> ThreadingHTTPServer:
    first_response = [True]

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802 - stdlib callback API
            request_body = self.rfile.read(int(self.headers["Content-Length"]))
            entered.set()
            if not release.wait(SYNC_WAIT_TIMEOUT_SECONDS):
                self.send_error(504, "synthetic test delay was not released")
                return
            response = _r1_ack_response(b_fields, request_body)
            response_body = response.body
            if corrupt_first_ack and first_response[0]:
                first_response[0] = False
                response_body = response_body[:-1] + (b"0" if response_body[-1:] != b"0" else b"1")
            self.send_response(response.status)
            for name, value in response.headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(response_body)))
            self.end_headers()
            self.wfile.write(response_body)

        def log_message(self, _format: str, *_args: object) -> None:
            return

    return ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def test_real_daemon_capture_and_drydown_progress_during_recovery_outage_and_http_delay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Real main-loop writes continue while recovery transport is failed or blocked."""
    monkeypatch.setenv("TERRARIUM_SENSORS_DIR", str(tmp_path))
    monkeypatch.setenv("SENSOR_OUTBOX_SENDER_ENABLED", "0")
    db_path = tmp_path / "daemon.sqlite"
    map_path = tmp_path / "sensor_map.json"
    calibration_path = tmp_path / "calibration.json"
    latest_template = tmp_path / "latest-{}.json"
    detected_path = tmp_path / "detected.json"
    provisioning_dir = tmp_path / "provisioning"
    credential_dir = tmp_path / "recovery-credentials"
    provisioning_dir.mkdir(mode=0o700)
    credential_dir.mkdir(mode=0o700)
    map_path.write_text(
        json.dumps({"probes": [{"channel": 0, "terrarium": "terra", "label": "temp"}]})
    )
    calibration_path.write_text("{}")

    for name, value in {
        "DB_PATH": str(db_path),
        "SENSOR_MAP_PATH": str(map_path),
        "CALIBRATION_PATH": str(calibration_path),
        "LATEST_PATH_TEMPLATE": str(latest_template),
        "DETECTED_CHANNELS_PATH": str(detected_path),
        "PROVISIONING_STATE_PATH": str(provisioning_dir),
    }.items():
        monkeypatch.setattr(daemon, name, value)
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "pi")
    monkeypatch.setattr(daemon, "OUTBOX_STORE", None)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "OUTBOX_QUOTA_BYTES", 2 * 1024 * 1024)
    monkeypatch.setattr(daemon, "READ_INTERVAL_SECONDS", 60)
    monkeypatch.setattr(daemon, "LIVE_READ_INTERVAL_SECONDS", 60)
    monkeypatch.setattr(daemon, "start_config_sync", lambda: None)
    monkeypatch.setattr(daemon, "start_outbox_sender", lambda: None)

    clock = _SimulatedClock()
    hardware_trace: list[tuple[str, object]] = []
    probe = _SyntheticProbe(clock, hardware_trace)
    _busio.I2C = lambda *_args: _SyntheticI2C()
    _tca9548a.TCA9548A = lambda _i2c: _SyntheticMux()

    def synthetic_sht31d(channel: int) -> _SyntheticProbe:
        if channel != 0:
            raise OSError("synthetic probe absent on this channel")
        return probe

    _sht31d.SHT31D = synthetic_sht31d

    old_pointer = make_test_p()
    new_pointer = make_test_p(
        producer_id="p-new-a",
        generation_id="44444444-4444-4444-8444-444444444444",
        fence=8,
    )
    setup = sqlite3.connect(db_path)
    try:
        transition_store = init_real_schema(setup)
        seed_real_active(setup, old_pointer)
        assert isinstance(transition_store, TransitionStore)
        setup.commit()
    finally:
        setup.close()

    sleep_requests: queue.Queue[int] = queue.Queue()
    sleep_advances: queue.Queue[bool] = queue.Queue()
    daemon_errors: list[BaseException] = []
    loop_clock = types.SimpleNamespace(now=lambda: clock.now())

    def fake_sleep(seconds: int) -> None:
        sleep_requests.put(seconds)
        try:
            advance = sleep_advances.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS)
        except queue.Empty as error:
            raise AssertionError(f"daemon sleep {seconds}s was not driven by test") from error
        if advance:
            clock.advance(seconds)

    monkeypatch.setattr(daemon, "datetime", loop_clock)
    monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)

    def run_daemon() -> None:
        try:
            daemon.running = True
            daemon.main()
        except BaseException as error:  # propagate daemon thread failures to the test
            daemon_errors.append(error)

    acquisition = threading.Thread(target=run_daemon, name="synthetic-real-sensor-daemon")
    http_entered = threading.Event()
    http_release = threading.Event()
    server = None
    server_thread = None
    replay_threads: list[threading.Thread] = []
    delayed_outcomes: list[object] = []
    successful_replay_outcomes: list[object] = []
    outage_outcomes: list[BaseException] = []
    outage_entered = threading.Event()
    outage_release = threading.Event()
    outage_manager_ref: list[RecoveryPiManager] = []
    replay_manager_ref: list[RecoveryPiManager] = []
    transport_transaction_states: list[bool] = []
    try:
        acquisition.start()
        _wait_until("first persisted daemon sample", lambda: _db_counts(db_path)[0] >= 1)
        before_apply = _db_counts(db_path)
        assert before_apply == (1, 2, 0, 1)  # one real sample; temp + humidity outbox events
        assert sleep_requests.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS) == 60

        # Execute an actual owner-pinned attestation, signed authorization, atomic map switch,
        # and activation ACK while acquisition is paused at its normal loop sleep.
        owner_result, binding = owner_b()
        pair_result, pair_envelope, _ = signed_pair(owner_result.sha256)
        recovery = RecoveryPiManager(
            sqlite3.connect(db_path, timeout=SQLITE_LOCK_TIMEOUT_SECONDS),
            RecoveryPiConfig(enabled=True, credential_dir=credential_dir, isolated_loopback=True),
            clock=lambda: 1_700_000_000.2,
        )
        try:
            recovery.save_credential(binding["fresh_credential_id"], TEST_KEY)
            recovery.save_owner_binding(binding)
            attestation, attestation_envelope = recovery.attest(
                pair_envelope,
                credential_id=binding["fresh_credential_id"],
            )
            auth_result, auth_envelope, _ = authorization(
                pair_result, attestation, binding, old_pointer, new_pointer
            )
            receipt, _ = recovery.apply(
                auth_envelope,
                context={"pair": pair_envelope, "attestation": attestation_envelope},
                credential_id=binding["fresh_credential_id"],
            )
            _ack_result, ack_envelope, _ = activation_ack(binding, auth_result, receipt)
            receipt_envelope = sign_recovery_envelope(receipt, TEST_KEY, OPTS)
            assert recovery.acknowledge(
                ack_envelope,
                credential_id=binding["fresh_credential_id"],
                context={"authorization": auth_envelope, "receipt": receipt_envelope},
            )
        finally:
            recovery.database.close()

        with sqlite3.connect(db_path) as conn:
            assert active_assignment(conn, "terra", "temp")[0]["producer_id"] == "p-new-a"
            assert conn.execute(
                "SELECT final_sequence FROM sensor_generation_seals "
                "WHERE producer_id=? AND generation_id=?",
                (old_pointer["producer_id"], old_pointer["generation_id"]),
            ).fetchone() == (2,)
        with sqlite3.connect(db_path) as conn:
            transition_after_switch = TransitionStore(conn)
            assert transition_after_switch is not None

        # A real failed loopback HTTP attempt persists pending replay state and returns; it must
        # not run on or retain the acquisition thread's SQLite transaction.
        probe_socket = __import__("socket").socket()
        probe_socket.bind(("127.0.0.1", 0))
        closed_port = probe_socket.getsockname()[1]
        probe_socket.close()
        with sqlite3.connect(db_path) as conn:
            cursor = conn.execute(
                "SELECT cursor FROM sensor_recovery_replay_state WHERE operation_id=?",
                (binding["operation_id"],),
            ).fetchone()
            assert cursor == (0,)

        def outage_transport(
            _method: str, url: str, headers: dict[str, str], body: bytes, timeout: float
        ):
            parsed = urlsplit(url)
            assert parsed.hostname == "recovery.invalid"
            assert parsed.path == REPLAY_ROUTE
            assert outage_manager_ref
            transport_transaction_states.append(outage_manager_ref[0].database.in_transaction)
            outage_entered.set()
            if not outage_release.wait(SYNC_WAIT_TIMEOUT_SECONDS):
                raise TimeoutError("synthetic outage delay was not released")
            client = http.client.HTTPConnection("127.0.0.1", closed_port, timeout=timeout)
            try:
                client.request("POST", parsed.path, body=body, headers=headers)
                return client.getresponse()
            finally:
                client.close()

        def run_outage() -> None:
            manager = _worker_manager(db_path, credential_dir)
            outage_manager_ref.append(manager)
            try:
                manager.replay(
                    binding["operation_id"],
                    transport=outage_transport,
                    credential_id=binding["fresh_credential_id"],
                    max_events=32,
                )
            except BaseException as error:
                outage_outcomes.append(error)
            finally:
                manager.database.close()

        outage = threading.Thread(target=run_outage, name="synthetic-recovery-outage")
        replay_threads.append(outage)
        outage.start()
        assert outage_entered.wait(SYNC_WAIT_TIMEOUT_SECONDS), "recovery worker never entered simulated outage"
        assert outage.is_alive()
        assert transport_transaction_states == [False]

        # Acquisition also advances while the recovery request is stalled before its loopback
        # connection fails, not just during a successful/retried replay request.
        sleep_advances.put(True)
        _wait_until("acquisition during simulated outage", lambda: _db_counts(db_path)[3] >= 2)
        assert _db_counts(db_path) == (2, 4, 0, 2)
        assert outage.is_alive()
        assert sleep_requests.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS) == 60
        outage_release.set()
        outage.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        assert not outage.is_alive()
        assert len(outage_outcomes) == 1
        assert type(outage_outcomes[0]).__name__ == "ReplayTransportError"
        with sqlite3.connect(db_path) as conn:
            assert conn.execute(
                "SELECT pending_batch_id FROM sensor_recovery_replay_state WHERE operation_id=?",
                (binding["operation_id"],),
            ).fetchone()[0]

        # Retry the same persisted batch over actual loopback HTTP. The responder deliberately
        # waits while the production daemon captures the switched assignment and runs dry-down.
        server = _install_loopback_http_server(
            binding, http_entered, http_release, corrupt_first_ack=True
        )
        server_thread = threading.Thread(target=server.serve_forever, name="synthetic-r1-loopback")
        server_thread.start()

        def delayed_http_transport(
            _method: str, url: str, headers: dict[str, str], body: bytes, timeout: float
        ):
            parsed = urlsplit(url)
            if parsed.hostname != "recovery.invalid" or parsed.path != REPLAY_ROUTE:
                raise AssertionError("recovery transport escaped the synthetic endpoint")
            assert replay_manager_ref
            transport_transaction_states.append(replay_manager_ref[-1].database.in_transaction)
            client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=timeout)
            try:
                client.request(
                    "POST",
                    parsed.path,
                    body=body,
                    headers={**headers, "Content-Type": "application/json"},
                )
                response = client.getresponse()
                response_body = response.read(16 * 1024 + 1)
                return types.SimpleNamespace(
                    status=response.status,
                    body=response_body,
                    headers=response.getheaders(),
                )
            finally:
                client.close()

        def run_replay() -> None:
            manager = _worker_manager(db_path, credential_dir)
            replay_manager_ref.append(manager)
            try:
                delayed_outcomes.append(
                    manager.replay(
                        binding["operation_id"],
                        transport=delayed_http_transport,
                        credential_id=binding["fresh_credential_id"],
                        max_events=32,
                    )
                )
            except BaseException as error:
                delayed_outcomes.append(error)
            finally:
                manager.database.close()

        replay = threading.Thread(target=run_replay, name="synthetic-recovery-http-delay")
        replay_threads.append(replay)
        replay.start()
        assert http_entered.wait(SYNC_WAIT_TIMEOUT_SECONDS), (
            "recovery replay never reached the loopback HTTP responder; "
            f"worker outcome={delayed_outcomes!r}"
        )

        # Run cycle 12:29 while HTTP is still blocked; this real main-loop write must use the
        # newly active producer/generation and must commit independently of replay's wait.
        sleep_advances.put(True)
        _wait_until(
            "post-switch acquisition during HTTP delay", lambda: _db_counts(db_path)[3] >= 3
        )
        during_sample_counts = _db_counts(db_path)
        assert during_sample_counts == (3, 6, 0, 3)
        assert transport_transaction_states == [False, False]
        with sqlite3.connect(db_path) as conn:
            assert (
                conn.execute(
                    "SELECT COUNT(*) FROM sensor_outbox WHERE producer_id='p-new-a' AND event_type='reading'"
                ).fetchone()[0]
                == 4
            )
        assert replay.is_alive(), "HTTP delay ended before concurrent acquisition was proven"
        assert sleep_requests.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS) == 60

        # Reach the production scheduled dry-down window while replay remains delayed. The real
        # daemon heater branch writes the marker before waiting; no enclosure heater is present.
        sleep_advances.put(True)
        next_sleep = sleep_requests.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS)
        assert next_sleep == 720, (
            f"expected production 720s heater window, got {next_sleep}; "
            f"clock={clock.now().isoformat()} trace={hardware_trace!r} errors={daemon_errors!r}"
        )
        assert probe.heater
        heater_counts = _db_counts(db_path)
        assert heater_counts == (4, 6, 1, 3)
        with sqlite3.connect(db_path) as conn:
            marker = conn.execute(
                "SELECT temp_c,humidity_pct,heater_active FROM sensor_samples "
                "WHERE heater_active=1 AND label=''"
            ).fetchone()
        assert marker == (None, None, 1)
        cycling_cache = json.loads(latest_template.with_name("latest-terra.json").read_text())
        assert cycling_cache["mode"] == "cycling" and cycling_cache["heater_active"] is True
        assert cycling_cache["timestamp"].startswith("2026-10-04T12:29")
        assert cycling_cache["probes"]["temp"]["temp_c"] == 24.25
        assert replay.is_alive()

        # Simulated 12-minute heater period and 3-minute settling window use the real daemon
        # control-flow path; after the blocked replay still has not returned, the daemon resumes
        # reads at 12:45 and advances real SQLite sample/outbox counts again.
        sleep_advances.put(True)
        assert sleep_requests.get(timeout=SYNC_WAIT_TIMEOUT_SECONDS) == 180
        _wait_until("synthetic SHT heater deactivation", lambda: not probe.heater)
        sleep_advances.put(True)
        _wait_until("post-drydown daemon reading", lambda: _db_counts(db_path)[3] >= 4)
        post_drydown_counts = _db_counts(db_path)
        assert post_drydown_counts == (5, 8, 1, 4)
        assert replay.is_alive()
        writes = [entry[1] for entry in hardware_trace if entry[0] == "heater-write"]
        assert [enabled for enabled, _timestamp in writes] == [True, False]
        assert [stamp[11:16] for _enabled, stamp in writes] == ["12:30", "12:42"]
        heater_on_index = next(
            index
            for index, entry in enumerate(hardware_trace)
            if entry[0] == "heater-write" and entry[1][0] is True
        )
        heater_off_index = next(
            index
            for index, entry in enumerate(hardware_trace)
            if index > heater_on_index and entry[0] == "heater-write" and entry[1][0] is False
        )
        assert not any(
            entry[0] in ("temperature-read", "humidity-read")
            for entry in hardware_trace[heater_on_index + 1 : heater_off_index]
        ), "sensor values were read while the SHT31 heater was energized"

        http_release.set()
        replay.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        assert not replay.is_alive()
        assert len(delayed_outcomes) == 1
        assert isinstance(delayed_outcomes[0], RecoveryProtocolError)
        with sqlite3.connect(db_path) as conn:
            cursor_status = conn.execute(
                "SELECT cursor,status,pending_batch_id FROM sensor_recovery_replay_state "
                "WHERE operation_id=?",
                (binding["operation_id"],),
            ).fetchone()
        assert cursor_status[0] == 0 and cursor_status[1] == "in_progress" and cursor_status[2]

        # The invalid signed ACK response leaves the persisted batch pending. A separate worker
        # retries it against the same loopback server, which now returns a valid shared-v1 ACK.
        def run_successful_replay() -> None:
            manager = _worker_manager(db_path, credential_dir)
            replay_manager_ref.append(manager)
            try:
                successful_replay_outcomes.append(
                    manager.replay(
                        binding["operation_id"],
                        transport=delayed_http_transport,
                        credential_id=binding["fresh_credential_id"],
                        max_events=32,
                    )
                )
            except BaseException as error:
                successful_replay_outcomes.append(error)
            finally:
                manager.database.close()

        success = threading.Thread(target=run_successful_replay, name="synthetic-recovery-success")
        replay_threads.append(success)
        success.start()
        success.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        assert not success.is_alive()
        assert len(successful_replay_outcomes) == 1
        assert not isinstance(successful_replay_outcomes[0], BaseException)
        assert successful_replay_outcomes[0].completed is True
        with sqlite3.connect(db_path) as conn:
            assert conn.execute(
                "SELECT cursor,status,pending_batch_id FROM sensor_recovery_replay_state "
                "WHERE operation_id=?",
                (binding["operation_id"],),
            ).fetchone() == (2, "completed", None)
    finally:
        daemon.running = False
        outage_release.set()
        http_release.set()
        # Release a main-loop wait if teardown follows an assertion failure.
        try:
            sleep_advances.put_nowait(False)
        except queue.Full:
            pass
        if server is not None:
            server.shutdown()
            server.server_close()
        if server_thread is not None:
            server_thread.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        if acquisition.is_alive():
            acquisition.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        for worker in replay_threads:
            if worker.is_alive():
                worker.join(timeout=THREAD_JOIN_TIMEOUT_SECONDS)
        assert not acquisition.is_alive(), "daemon loop did not stop during test cleanup"
        assert not daemon_errors, f"daemon thread raised: {daemon_errors!r}"
