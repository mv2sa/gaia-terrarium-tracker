"""Small subprocess proof that recovery rehearsal leaves real local telemetry stores usable.

This is explicitly not Pi activation, network replay, or physical heater verification. It uses the
production SensorOutboxStore and TransitionStore on an isolated private SQLite copy.
"""

from __future__ import annotations

import os
import http.client
import json
import secrets
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from sensors.sensor_outbox import SensorOutboxStore  # noqa: E402
from sensors.test_sensor_recovery_protocol_fixtures import make_test_p  # noqa: E402
from sensors.sensor_transition_store import TransitionStore  # noqa: E402
from sensors.test_sensor_recovery_pi_helpers import _revision_bytes, init_real_schema, seed_db  # noqa: E402
from sensors.sensor_mapping import initialize_mapping, seed_active_assignments  # noqa: E402
from sensors.sensor_event_payload import hash_sensor_payload  # noqa: E402
from sensors.sensor_recovery_pi import RecoveryPiConfig, RecoveryPiManager  # noqa: E402


def _manager(db: sqlite3.Connection, credential_dir: str, *, clock=None) -> RecoveryPiManager:
    return RecoveryPiManager(
        db,
        RecoveryPiConfig(enabled=True, credential_dir=credential_dir, isolated_loopback=True),
        clock=clock or time.time,
        nonce_factory=secrets.token_hex,
    )


def _request_data() -> dict:
    return json.load(sys.stdin)


def _event_from_row(row: dict) -> dict:
    return {
        key: row[key]
        for key in (
            "producer_id",
            "generation_id",
            "sequence",
            "event_type",
            "terrarium_id",
            "label",
            "config_revision_id",
            "calibration_revision_id",
            "observed_at_utc",
            "original_timestamp",
            "source_timezone",
            "raw_value",
            "raw_unit",
            "calibrated_value",
            "calibrated_unit",
            "heater_state",
            "heater_reason",
            "gap_range_end",
            "gap_reason",
            "payload_hash",
        )
        if key in row and row[key] is not None
    }


def _tail_event(pointer: dict, sequence: int) -> dict:
    event = {
        "producer_id": pointer["producer_id"],
        "generation_id": pointer["generation_id"],
        "sequence": sequence,
        "event_type": "reading",
        "terrarium_id": pointer["terrarium_id"],
        "label": pointer["label"],
        "config_revision_id": pointer["config_revision"]["id"],
        "calibration_revision_id": pointer["calibration_revision"]["id"],
        "observed_at_utc": f"2026-10-01T12:{sequence:02d}:00.000Z",
        "original_timestamp": f"2026-10-01T12:{sequence:02d}:00.000Z",
        "source_timezone": "UTC",
        "raw_value": 20.0 + sequence,
        "raw_unit": "C",
        "calibrated_value": 20.0 + sequence,
        "calibrated_unit": "C",
    }
    event["payload_hash"] = hash_sensor_payload(event)
    return event


def _init_pi(data: dict) -> dict:
    database_path = data["database_path"]
    credential_dir = data["credential_dir"]
    pointer = data["pointer"]
    connection = sqlite3.connect(database_path)
    try:
        transition_store = init_real_schema(connection)
        assignment = {
            "terrarium_id": pointer["terrarium_id"],
            "label": pointer["label"],
            "producer_id": pointer["producer_id"],
            "generation_id": pointer["generation_id"],
            "fence": pointer["fence"],
            "config_revision_id": pointer["config_revision"]["id"],
            "config_revision_sha256": pointer["config_revision"]["sha256"],
            "calibration_revision_id": pointer["calibration_revision"]["id"],
            "calibration_revision_sha256": pointer["calibration_revision"]["sha256"],
        }
        initialize_mapping(
            connection, expected_scopes=[(pointer["terrarium_id"], pointer["label"])]
        )
        seed_active_assignments(
            connection,
            [
                (
                    assignment,
                    bytes.fromhex(pointer["config_revision"]["payload_hex"]),
                    bytes.fromhex(pointer["calibration_revision"]["payload_hex"]),
                )
            ],
        )
        outbox = SensorOutboxStore(database_path, lambda *_: True)
        outbox.initialize(connection=connection)
        connection.execute(
            "CREATE TABLE synthetic_safety_progress (tick INTEGER PRIMARY KEY, phase TEXT NOT NULL)"
        )
        events = [_event_from_row(row) for row in data["archive_events"]]
        events.extend(_tail_event(pointer, sequence) for sequence in range(6, 11))
        for event in events:
            connection.execute(
                "INSERT INTO sensor_outbox (producer_id,generation_id,sequence,payload_hash,event_type,event_json,acknowledged,delivery_state) "
                "VALUES (?,?,?,?,?,?,1,'acknowledged')",
                (
                    event["producer_id"],
                    event["generation_id"],
                    event["sequence"],
                    event["payload_hash"],
                    event["event_type"],
                    json.dumps(event, separators=(",", ":"), ensure_ascii=False),
                ),
            )
        connection.execute(
            "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
            (pointer["producer_id"], pointer["generation_id"], 10),
        )
        connection.commit()
        manager = _manager(connection, credential_dir)
        manager.save_credential(
            data["binding"]["fresh_credential_id"], bytes.fromhex(data["key_hex"])
        )
        manager.save_owner_binding(data["binding"])
        return {
            "events": len(events),
            "rows": connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0],
            "transition_store": transition_store is not None,
        }
    finally:
        connection.close()


def _http_transport(
    database: sqlite3.Connection,
    _method: str,
    url: str,
    headers: dict[str, str],
    body: bytes,
    timeout: float,
):
    parsed = urlsplit(url)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in ("127.0.0.1", "localhost")
        or parsed.username
        or parsed.password
    ):
        raise ValueError("test recovery transport only permits literal loopback HTTP")
    client = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
    try:
        database.execute("INSERT INTO synthetic_safety_progress (phase) VALUES ('during-replay')")
        database.commit()
        wire_headers = {**headers, "Content-Type": "application/json"}
        client.request("POST", parsed.path, body=body, headers=wire_headers)
        response = client.getresponse()
        response_body = response.read(16 * 1024 + 1)
        database.execute(
            "INSERT INTO synthetic_safety_progress (phase) VALUES ('after-replay-request')"
        )
        database.commit()
        if response.status >= 300:
            raise RuntimeError(
                f"loopback HTTP {response.status}: {response_body[:128].decode('utf-8', errors='replace')}"
            )
        return type(
            "Response",
            (),
            {
                "status": response.status,
                "body": response_body,
                "headers": response.getheaders(),
            },
        )()
    finally:
        client.close()


def run_cli() -> None:
    """Private subprocess entry point used by the Node two-server acceptance test."""
    os.umask(0o077)
    data = _request_data()
    operation = data["operation"]
    if operation == "init":
        result = _init_pi(data)
    else:
        connection = sqlite3.connect(data["database_path"])
        try:
            if operation not in ("progress", "inventory"):
                connection.execute(
                    "INSERT INTO synthetic_safety_progress (phase) VALUES (?)",
                    (f"local-{operation}",),
                )
                connection.commit()
            manager = _manager(connection, data["credential_dir"])
            credential_id = data["binding"]["fresh_credential_id"]
            if operation == "attest":
                _event = manager.attest(data["pair_envelope"], credential_id=credential_id)
                result = {
                    "artifact": _event[0].raw.decode("utf-8"),
                    "envelope": _event[1].raw.decode("utf-8"),
                }
            elif operation == "apply":
                receipt = manager.apply(
                    data["authorization_envelope"],
                    context={
                        "pair": data["pair_envelope"],
                        "attestation": data["attestation_envelope"],
                    },
                    credential_id=credential_id,
                )
                result = {
                    "artifact": receipt[0].raw.decode("utf-8"),
                    "envelope": receipt[1].raw.decode("utf-8"),
                }
            elif operation == "acknowledge":
                result = {
                    "acknowledged": manager.acknowledge(
                        data["activation_ack_envelope"],
                        credential_id=credential_id,
                        context={
                            "authorization": data["authorization_envelope"],
                            "receipt": data["receipt_envelope"],
                        },
                    )
                }
            elif operation == "inventory":
                from sensors.sensor_recovery_pi import find_missing_outbox_intervals

                gaps = find_missing_outbox_intervals(
                    connection,
                    data["producer_id"],
                    data["generation_id"],
                    data["final_sequence"],
                    terrarium_id=data["terrarium_id"],
                    label=data["label"],
                )
                result = {"missing": gaps}
            elif operation == "delete_outbox":
                cursor = connection.execute(
                    "DELETE FROM sensor_outbox WHERE producer_id=? AND generation_id=? AND sequence=?",
                    (data["producer_id"], data["generation_id"], data["sequence"]),
                )
                connection.commit()
                result = {
                    "deleted": cursor.rowcount,
                    "remaining": connection.execute(
                        "SELECT COUNT(*) FROM sensor_outbox"
                    ).fetchone()[0],
                }
            elif operation == "progress":
                result = {
                    "total_ticks": connection.execute(
                        "SELECT COUNT(*) FROM synthetic_safety_progress"
                    ).fetchone()[0],
                    "outage_ticks": connection.execute(
                        "SELECT COUNT(*) FROM synthetic_safety_progress WHERE phase='local-attest'"
                    ).fetchone()[0],
                    "replay_ticks": connection.execute(
                        "SELECT COUNT(*) FROM synthetic_safety_progress WHERE phase IN ('during-replay','after-replay-request')"
                    ).fetchone()[0],
                }
            elif operation == "replay":
                connection.execute(
                    "INSERT INTO synthetic_safety_progress (phase) VALUES ('before-replay')"
                )
                connection.commit()

                def transport(method, url, headers, body, timeout):
                    response = _http_transport(connection, method, url, headers, body, timeout)
                    if (
                        data.get("drop_first_response")
                        and connection.execute(
                            "SELECT COUNT(*) FROM synthetic_safety_progress WHERE phase='after-replay-request'"
                        ).fetchone()[0]
                        == 1
                    ):
                        raise ConnectionError("synthetic lost-response restart boundary")
                    return response

                try:
                    replay = manager.replay(
                        data["binding"]["operation_id"],
                        transport=transport,
                        credential_id=credential_id,
                        max_events=256,
                    )
                except Exception as error:
                    if not data.get("drop_first_response"):
                        raise
                    pending = connection.execute(
                        "SELECT pending_batch_bytes FROM sensor_recovery_replay_state WHERE operation_id=?",
                        (data["binding"]["operation_id"],),
                    ).fetchone()
                    result = {
                        "completed": False,
                        "lost_response": True,
                        "pending_batch_sha256": __import__("hashlib").sha256(pending[0]).hexdigest()
                        if pending and pending[0]
                        else None,
                        "progress_ticks": connection.execute(
                            "SELECT COUNT(*) FROM synthetic_safety_progress"
                        ).fetchone()[0],
                        "failure_type": type(error).__name__,
                    }
                else:
                    connection.execute(
                        "INSERT INTO synthetic_safety_progress (phase) VALUES ('after-replay')"
                    )
                    connection.commit()
                    result = {
                        "completed": replay.completed,
                        "identities": replay.replayed_identities_count,
                        "events": replay.total_events_replayed,
                        "missing": {
                            f"{key[0]}/{key[1]}": value
                            for key, value in replay.missing_intervals.items()
                        },
                        "progress_ticks": connection.execute(
                            "SELECT COUNT(*) FROM synthetic_safety_progress"
                        ).fetchone()[0],
                        "delivery": connection.execute(
                            "SELECT sequence,delivery_state,acknowledged FROM sensor_outbox ORDER BY sequence"
                        ).fetchall(),
                    }
            else:
                raise ValueError("unknown private harness operation")
        finally:
            connection.close()
    print(json.dumps(result, separators=(",", ":"), ensure_ascii=True))


def test_real_outbox_and_transition_store_continue_in_private_copy(tmp_path: Path) -> None:
    os.chmod(tmp_path, 0o700)
    database_path = tmp_path / "local-copy.sqlite"
    connection = sqlite3.connect(database_path)
    try:
        old = make_test_p()
        seed_db(connection, old, count=0)
        transition_store = TransitionStore(connection)
        assert transition_store is not None
        outbox = SensorOutboxStore(str(database_path), lambda *_: True)

        assignment = {
            "terrarium_id": old["terrarium_id"],
            "label": old["label"],
            "producer_id": old["producer_id"],
            "generation_id": old["generation_id"],
            "fence": old["fence"],
            "config_revision_id": old["config_revision"]["id"],
            "config_revision_sha256": old["config_revision"]["sha256"],
            "calibration_revision_id": old["calibration_revision"]["id"],
            "calibration_revision_sha256": old["calibration_revision"]["sha256"],
        }
        captured = outbox.capture_reading(
            assignment,
            _revision_bytes(old, "config"),
            _revision_bytes(old, "calibration"),
            original_timestamp="2026-10-04T12:00:00Z",
            source_timezone="UTC",
            raw_value=24.0,
            raw_unit="C",
            calibrated_value=24.0,
            calibrated_unit="C",
        )
        assert captured["sequence"] == 1
        row = connection.execute(
            "SELECT event_type, delivery_state FROM sensor_outbox WHERE producer_id=? AND generation_id=? AND sequence=1",
            (old["producer_id"], old["generation_id"]),
        ).fetchone()
        assert row == ("reading", "unsent")
        sample_count = connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()[0]
        assert sample_count == 1
    finally:
        connection.close()


if __name__ == "__main__":
    run_cli()
