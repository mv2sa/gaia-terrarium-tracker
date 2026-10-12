import hashlib
import hmac
import importlib.util
import json
import sqlite3
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError

import pytest

from sensors.sensor_outbox import SensorOutboxStore
from sensors.sensor_outbox_sender import (
    MAX_BODY_BYTES,
    MAX_EVENTS,
    PATH,
    HostileAckError,
    SensorOutboxSender,
    SensorSenderUnavailable,
    TerminalFaultConflict,
)


SECRET = b"sender-secret"
SIGNER_SECRET = b"active-secret"


@pytest.fixture
def sender_setup(tmp_path):
    path = tmp_path / "outbox.db"
    store = SensorOutboxStore(str(path), lambda *_: True)
    store.initialize()
    assignment = {
        "producer_id": "producer",
        "generation_id": "generation",
        "fence": 7,
        "terrarium_id": "terra",
        "label": "Temperature",
    }

    def add(sequence, *, state="unsent", gap_end=None, padding=""):
        event = {
            "producer_id": "producer",
            "generation_id": "generation",
            "sequence": sequence,
            "event_type": "reading",
            "padding": padding,
        }
        if gap_end is not None:
            event.update(event_type="gap_marker", gap_range_end=gap_end, gap_reason="outbox_quota")
        encoded = json.dumps(event, separators=(",", ":"))
        connection = sqlite3.connect(path)
        connection.execute(
            "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,?)",
            ("producer", "generation", sequence, "a" * 64, event["event_type"], encoded, state),
        )
        connection.commit()
        connection.close()
        return event

    def states():
        connection = sqlite3.connect(path)
        rows = connection.execute(
            "SELECT sequence,acknowledged,delivery_state FROM sensor_outbox ORDER BY sequence"
        ).fetchall()
        connection.close()
        return rows

    return store, assignment, add, states


def ack_response(
    batch_id,
    body,
    *,
    committed=1,
    assignment=None,
    node_id="node",
    credential_id="credential",
    signer_id="active",
    secret=SIGNER_SECRET,
    mutate=None,
    headers_mutate=None,
    as_reader=False,
    body_as_text=False,
    status=200,
):
    assignment = assignment or {"generation_id": "generation", "fence": 7}
    request_digest = hashlib.sha256(body).hexdigest()
    value = {
        "batch_id": batch_id,
        "committed_through_sequence": committed,
        "fence": assignment["fence"],
        "generation_id": assignment["generation_id"],
        "node_id": node_id,
        "protocol_version": "v1",
        "request_body_sha256": request_digest,
        "request_credential_id": credential_id,
        "signing_credential_id": signer_id,
    }
    if mutate:
        value = mutate(value)
    raw = json.dumps(value, separators=(",", ":")).encode()
    digest = hashlib.sha256(raw).hexdigest()
    base = (
        f"protocol_version:v1\nmethod:POST\npath:{PATH}\nnode_id:{node_id}\n"
        f"batch_id:{batch_id}\ngeneration_id:{assignment['generation_id']}\n"
        f"fence:{assignment['fence']}\nrequest_credential_id:{credential_id}\n"
        f"signing_credential_id:{signer_id}\nrequest_body_sha256:{request_digest}\n"
        f"committed_through_sequence:{value.get('committed_through_sequence', 0) if isinstance(value, dict) else 0}\n"
        f"body_sha256:{digest}\n"
    )
    headers = {
        "X-TT-ACK-Protocol-Version": "v1",
        "X-TT-ACK-Body-SHA256": digest,
        "X-TT-ACK-Signing-Credential-Id": signer_id,
        "X-TT-ACK-Signature": hmac.new(secret, base.encode(), hashlib.sha256).hexdigest(),
    }
    if headers_mutate:
        headers_mutate(headers)
    payload = raw.decode() if body_as_text else raw
    if as_reader:
        def read(size=-1):
            data = payload if isinstance(payload, bytes) else payload.encode("utf-8")
            return data if size is None or size < 0 else data[:size]
        return SimpleNamespace(status=status, headers=headers, read=read)
    return SimpleNamespace(status=status, headers=headers, body=payload)


def make_sender(store, assignment, transport, **overrides):
    options = dict(
        transport=transport,
        clock=lambda: 1234.9,
        nonce_factory=lambda: "0" * 64,
        batch_id_factory=lambda: "batch",
        active_signer_id="active",
        active_signer_secret=SIGNER_SECRET,
    )
    options.update(overrides)
    return SensorOutboxSender(
        store, "https://server/", "credential", "node", SECRET, assignment, **options
    )


def valid_transport(committed, assignment, calls=None):
    def transport(method, url, headers, body, timeout):
        if calls is not None:
            calls.append((method, url, headers, body, timeout))
        return ack_response(
            headers["X-TT-Batch-Id"], body, committed=committed, assignment=assignment
        )

    return transport


def test_successful_partial_ack_and_exact_request_signature(sender_setup):
    store, assignment, add, states = sender_setup
    add(1)
    add(2)
    add(3)
    calls = []
    sender = make_sender(store, assignment, valid_transport(2, assignment, calls))
    assert sender.send_once() is True
    assert states() == [(1, 1, "acknowledged"), (2, 1, "acknowledged"), (3, 0, "in_flight")]
    method, url, headers, body, timeout = calls[0]
    assert (method, url, timeout) == ("POST", "https://server/api/node/v1/sensor-batches", 30)
    assert json.loads(body)["events"][0]["sequence"] == 1
    canonical = "".join(
        f"{key}:{value}\n"
        for key, value in (
            ("protocol_version", "v1"),
            ("method", "POST"),
            ("path", PATH),
            ("credential_id", "credential"),
            ("node_id", "node"),
            ("batch_id", "batch"),
            ("generation_id", "generation"),
            ("fence", "7"),
            ("body_sha256", hashlib.sha256(body).hexdigest()),
            ("timestamp", "1234"),
            ("nonce", "0" * 64),
        )
    )
    assert (
        headers["X-TT-Signature"]
        == hmac.new(SECRET, canonical.encode(), hashlib.sha256).hexdigest()
    )


def test_signed_excessive_high_water_never_acknowledges_unsent_rows(sender_setup):
    store, assignment, add, states = sender_setup
    add(1)
    add(2)
    sender = make_sender(store, assignment, valid_transport(999, assignment), max_events=1)
    assert sender.send_once() is True
    assert states() == [(1, 1, "acknowledged"), (2, 0, "unsent")]


def test_crash_recovery_duplicate_delivery_and_reordering_are_idempotent(sender_setup):
    store, assignment, add, states = sender_setup
    add(2, state="in_flight")
    add(1, state="in_flight")
    add(3)
    sender = make_sender(store, assignment, valid_transport(2, assignment))
    assert sender.send_once() is True
    assert states() == [(1, 1, "acknowledged"), (2, 1, "acknowledged"), (3, 0, "in_flight")]
    assert sender.send_once() is True
    assert states() == [(1, 1, "acknowledged"), (2, 1, "acknowledged"), (3, 0, "in_flight")]


def test_gap_marker_advances_selection_through_range_end(sender_setup):
    store, assignment, add, states = sender_setup
    add(1, gap_end=4)
    add(5)
    sent = []
    sender = make_sender(store, assignment, valid_transport(4, assignment, sent))
    assert sender.send_once() is True
    assert [event["sequence"] for event in json.loads(sent[0][3])["events"]] == [1, 5]
    assert states() == [(1, 1, "acknowledged"), (5, 0, "in_flight")]


def test_count_byte_and_contiguity_bounds(sender_setup):
    store, assignment, add, _states = sender_setup
    add(1)
    add(2)
    add(4)
    calls = []
    sender = make_sender(store, assignment, valid_transport(1, assignment, calls), max_events=1)
    assert sender.send_once() is True
    assert len(json.loads(calls[0][3])["events"]) == 1
    # A body one byte smaller than its first event is retained and never handed to transport.
    add(5, padding="x" * 50)
    probe = store.connect(store.db_path)
    body_size = len(
        sender._body(
            "batch",
            [
                json.loads(
                    probe.execute(
                        "SELECT event_json FROM sensor_outbox WHERE sequence=2"
                    ).fetchone()[0]
                )
            ],
        )
    )
    probe.close()
    no_network = Mock()
    too_small = make_sender(store, assignment, no_network, max_body_bytes=body_size - 1)
    assert too_small.send_once() is False
    no_network.assert_not_called()
    connection = sqlite3.connect(store.db_path)
    connection.execute("DELETE FROM sensor_outbox")
    connection.commit()
    connection.close()
    add(1)
    add(3)
    gap_sender = make_sender(store, assignment, Mock())
    assert [event["sequence"] for event in gap_sender._batch()[1]] == [1]


def test_atomic_selection_rolls_back_if_batch_construction_fails(sender_setup):
    store, assignment, add, states = sender_setup
    add(1)
    connection = sqlite3.connect(store.db_path)
    connection.execute("UPDATE sensor_outbox SET event_json='{' WHERE sequence=1")
    connection.commit()
    connection.close()
    sender = make_sender(store, assignment, Mock())
    connection = sqlite3.connect(store.db_path)
    connection.execute(
        "CREATE TABLE sensor_outbox_terminal_faults (producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, sequence INTEGER NOT NULL, fault_code TEXT NOT NULL, event_bytes BLOB NOT NULL, event_sha256 TEXT NOT NULL, PRIMARY KEY(producer_id,generation_id,sequence))"
    )
    connection.commit()
    connection.close()
    assert sender.send_once() is False
    assert states() == [(1, 0, "unsent")]


def sealed_assignment(assignment, final_sequence=2):
    return {
        **assignment,
        "config_revision_id": "config",
        "calibration_revision_id": "calibration",
        "final_sequence": final_sequence,
    }


def terminal_schema(path):
    connection = sqlite3.connect(path)
    connection.execute(
        "CREATE TABLE sensor_outbox_terminal_faults (producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, sequence INTEGER NOT NULL, fault_code TEXT NOT NULL, event_bytes BLOB NOT NULL, event_sha256 TEXT NOT NULL, PRIMARY KEY(producer_id,generation_id,sequence))"
    )
    connection.commit()
    connection.close()


def test_sealed_sender_preserves_v1_body_shape_and_validates_exact_envelope(sender_setup):
    store, assignment, _add, states = sender_setup
    terminal_schema(store.db_path)
    event = {
        "producer_id": "producer",
        "generation_id": "generation",
        "sequence": 1,
        "event_type": "reading",
        "terrarium_id": "terra",
        "label": "Temperature",
        "config_revision_id": "config",
        "calibration_revision_id": "calibration",
    }
    connection = sqlite3.connect(store.db_path)
    encoded = json.dumps(event, separators=(",", ":"))
    connection.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("producer", "generation", 1, "a" * 64, "reading", encoded),
    )
    connection.commit()
    connection.close()
    calls = []
    sealed = sealed_assignment(assignment)
    sender = make_sender(store, sealed, valid_transport(1, sealed, calls))
    assert sender.send_once()
    assert tuple(json.loads(calls[0][3])) == (
        "batch_id",
        "node_id",
        "producer_id",
        "generation_id",
        "fence",
        "terrarium_id",
        "label",
        "events",
    )
    assert states() == [(1, 1, "acknowledged")]


@pytest.mark.parametrize(
    "mutate,code",
    [
        (lambda event: {**event, "config_revision_id": "wrong"}, "SENSOR_OUTBOX_ENVELOPE_MISMATCH"),
        (lambda event: {**event, "sequence": 2}, "SENSOR_OUTBOX_ENVELOPE_MISMATCH"),
        (lambda event: {**event, "gap_range_end": 3}, "SENSOR_OUTBOX_ABOVE_FINAL_SEQUENCE"),
    ],
)
def test_sealed_faults_are_immutable_and_rows_remain_unsent(sender_setup, mutate, code):
    store, assignment, _add, states = sender_setup
    terminal_schema(store.db_path)
    event = {
        "producer_id": "producer",
        "generation_id": "generation",
        "sequence": 1,
        "event_type": "reading",
        "terrarium_id": "terra",
        "label": "Temperature",
        "config_revision_id": "config",
        "calibration_revision_id": "calibration",
    }
    event = mutate(event)
    raw = json.dumps(event, separators=(",", ":"))
    connection = sqlite3.connect(store.db_path)
    connection.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("producer", "generation", 1, "a" * 64, "reading", raw),
    )
    connection.commit()
    connection.close()
    sender = make_sender(store, sealed_assignment(assignment), Mock())
    assert sender.send_once() is False
    assert states() == [(1, 0, "unsent")]
    connection = sqlite3.connect(store.db_path)
    fault = connection.execute(
        "SELECT fault_code,event_bytes,event_sha256 FROM sensor_outbox_terminal_faults"
    ).fetchone()
    assert fault == (code, raw.encode(), hashlib.sha256(raw.encode()).hexdigest())
    connection.close()


def test_terminal_fault_schema_missing_and_conflict_fail_closed(sender_setup):
    store, assignment, add, _states = sender_setup
    add(1)
    sender = make_sender(store, sealed_assignment(assignment, 0), Mock())
    with pytest.raises(SensorSenderUnavailable):
        sender.send_once()
    terminal_schema(store.db_path)
    connection = sqlite3.connect(store.db_path)
    raw = connection.execute("SELECT event_json FROM sensor_outbox").fetchone()[0]
    connection.execute(
        "INSERT INTO sensor_outbox_terminal_faults VALUES (?,?,?,?,?,?)",
        (
            "producer",
            "generation",
            1,
            "OTHER",
            raw.encode(),
            hashlib.sha256(raw.encode()).hexdigest(),
        ),
    )
    connection.commit()
    connection.close()
    with pytest.raises(TerminalFaultConflict):
        sender.send_once()


def test_terminal_fault_exact_replay_is_idempotent_and_incompatible_schema_fails(sender_setup):
    store, assignment, add, _states = sender_setup
    add(1)
    terminal_schema(store.db_path)
    sender = make_sender(store, sealed_assignment(assignment, 0), Mock())
    assert sender.send_once() is False
    assert sender.send_once() is False
    connection = sqlite3.connect(store.db_path)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox_terminal_faults").fetchone() == (
        1,
    )
    connection.execute("DROP TABLE sensor_outbox_terminal_faults")
    connection.execute("CREATE TABLE sensor_outbox_terminal_faults(wrong TEXT)")
    connection.commit()
    connection.close()
    with pytest.raises(SensorSenderUnavailable):
        sender.send_once()


def test_terminal_fault_database_error_is_typed_unavailable(sender_setup):
    store, assignment, add, _states = sender_setup
    add(1)
    terminal_schema(store.db_path)
    connection = sqlite3.connect(store.db_path)
    connection.execute("DROP TABLE sensor_outbox_terminal_faults")
    connection.execute(
        "CREATE VIEW sensor_outbox_terminal_faults AS SELECT 1 producer_id,2 generation_id,3 sequence,4 fault_code,5 event_bytes,6 event_sha256"
    )
    connection.commit()
    connection.close()
    sender = make_sender(store, sealed_assignment(assignment, 0), Mock())
    with pytest.raises(SensorSenderUnavailable):
        sender.send_once()


def test_scalar_json_records_terminal_fault(sender_setup):
    store, assignment, _add, states = sender_setup
    terminal_schema(store.db_path)
    connection = sqlite3.connect(store.db_path)
    connection.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("producer", "generation", 1, "a" * 64, "reading", "[]"),
    )
    connection.commit()
    connection.close()
    sender = make_sender(store, sealed_assignment(assignment), Mock())
    assert sender.send_once() is False
    assert states() == [(1, 0, "unsent")]


@pytest.mark.parametrize("range_end", [True, "x", 0])
def test_malformed_gap_ranges_are_typed_terminal_faults(sender_setup, range_end):
    store, assignment, _add, states = sender_setup
    terminal_schema(store.db_path)
    event = {
        "producer_id": "producer",
        "generation_id": "generation",
        "sequence": 1,
        "event_type": "gap_marker",
        "gap_range_end": range_end,
        "terrarium_id": "terra",
        "label": "Temperature",
        "config_revision_id": "config",
        "calibration_revision_id": "calibration",
    }
    raw = json.dumps(event, separators=(",", ":"))
    connection = sqlite3.connect(store.db_path)
    connection.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("producer", "generation", 1, "a" * 64, "gap_marker", raw),
    )
    connection.commit()
    connection.close()
    sender = make_sender(store, sealed_assignment(assignment), Mock())
    assert sender.send_once() is False
    assert states() == [(1, 0, "unsent")]
    connection = sqlite3.connect(store.db_path)
    assert connection.execute(
        "SELECT fault_code FROM sensor_outbox_terminal_faults"
    ).fetchone() == ("SENSOR_OUTBOX_INVALID_GAP_RANGE",)
    connection.close()


def test_sealed_sender_uses_immutable_envelope_after_caller_mutation(sender_setup):
    store, assignment, _add, _states = sender_setup
    terminal_schema(store.db_path)
    event = {
        "producer_id": "producer",
        "generation_id": "generation",
        "sequence": 1,
        "event_type": "reading",
        "terrarium_id": "terra",
        "label": "Temperature",
        "config_revision_id": "config",
        "calibration_revision_id": "calibration",
    }
    raw = json.dumps(event, separators=(",", ":"))
    connection = sqlite3.connect(store.db_path)
    connection.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("producer", "generation", 1, "a" * 64, "reading", raw),
    )
    connection.commit()
    connection.close()
    sealed = sealed_assignment(assignment)
    original = dict(sealed)
    calls = []
    sender = make_sender(store, sealed, valid_transport(1, original, calls))
    sealed.update(
        {
            "producer_id": "evil",
            "generation_id": "evil",
            "fence": 99,
            "terrarium_id": "evil",
            "label": "evil",
        }
    )
    assert sender.send_once() is True
    body = json.loads(calls[0][3])
    assert (
        body["producer_id"],
        body["generation_id"],
        body["fence"],
        body["terrarium_id"],
        body["label"],
    ) == ("producer", "generation", 7, "terra", "Temperature")


@pytest.mark.parametrize(
    "failure", [TimeoutError(), OSError(), HTTPError("u", 503, "maintenance", {}, None)]
)
def test_transport_failures_retain_every_row(sender_setup, failure):
    store, assignment, add, states = sender_setup
    add(1)
    sender = make_sender(store, assignment, Mock(side_effect=failure))
    assert sender.send_once() is False
    assert states() == [(1, 0, "in_flight")]


def test_retry_status_and_missing_status_behavior(sender_setup):
    store, assignment, add, states = sender_setup
    add(1)
    retry = make_sender(store, assignment, lambda *_: SimpleNamespace(status=503))
    assert retry.send_once() is False
    assert states() == [(1, 0, "in_flight")]
    sender = make_sender(store, assignment, valid_transport(1, assignment))
    probe = store.connect(store.db_path)
    response = ack_response(
        "batch",
        sender._body(
            "batch",
            [json.loads(probe.execute("SELECT event_json FROM sensor_outbox").fetchone()[0])],
        ),
        assignment=assignment,
    )
    probe.close()
    del response.status
    sender.transport = lambda *_: response
    assert sender.send_once() is True


def test_empty_outbox_and_acquisition_are_network_independent(sender_setup):
    store, assignment, _add, states = sender_setup
    transport = Mock()
    sender = make_sender(store, assignment, transport)
    assert sender.send_once() is False
    captured = store.capture_reading(
        {**assignment, "config_revision_id": "config", "calibration_revision_id": "calibration"},
        b"config",
        b"calibration",
        observed_at_utc="2026-08-01T12:00:00.000Z",
        original_timestamp="local",
        source_timezone="UTC",
        raw_value=20,
        raw_unit="C",
        calibrated_value=20,
        calibrated_unit="C",
    )
    assert captured["sequence"] == 1
    assert states() == [(1, 0, "unsent")]
    transport.assert_not_called()


def test_ack_envelope_failures_acknowledge_nothing(sender_setup):
    store, assignment, add, states = sender_setup
    add(1)
    sender = make_sender(store, assignment, lambda *_: None)
    probe = store.connect(store.db_path)
    body = sender._body(
        "batch", [json.loads(probe.execute("SELECT event_json FROM sensor_outbox").fetchone()[0])]
    )
    probe.close()
    cases = [
        ack_response(
            "batch",
            body,
            assignment=assignment,
            headers_mutate=lambda h: h.pop("X-TT-ACK-Signature"),
        ),
        ack_response(
            "batch",
            body,
            assignment=assignment,
            headers_mutate=lambda h: h.update({"X-TT-ACK-Signature": "0" * 64}),
        ),
        ack_response(
            "batch",
            body,
            assignment=assignment,
            headers_mutate=lambda h: h.update({"X-TT-ACK-Protocol-Version": "v2"}),
        ),
        ack_response(
            "batch",
            body,
            assignment=assignment,
            headers_mutate=lambda h: h.update({"X-TT-ACK-Body-SHA256": "0" * 64}),
        ),
        ack_response("batch", body, assignment=assignment, signer_id="other"),
        SimpleNamespace(
            status=200,
            headers={
                "X-TT-ACK-Protocol-Version": "v1",
                "X-TT-ACK-Body-SHA256": hashlib.sha256(b"{").hexdigest(),
                "X-TT-ACK-Signing-Credential-Id": "active",
                "X-TT-ACK-Signature": "0" * 64,
            },
            body=b"{",
        ),
    ]
    hostile_cases = [True, True, False, False, True, False]
    for response, hostile in zip(cases, hostile_cases):
        sender.transport = lambda *_, response=response: response
        if hostile:
            with pytest.raises(HostileAckError):
                sender.send_once()
        else:
            assert sender.send_once() is False
        assert states() == [(1, 0, "in_flight")]


def test_ack_exact_json_and_every_request_binding(sender_setup):
    store, assignment, add, _states = sender_setup
    event = add(1)
    sender = make_sender(store, assignment, lambda *_: None)
    body = sender._body("batch", [event])
    mutations = [
        lambda _v: [],
        lambda v: {**v, "extra": 1},
        *[
            (lambda key, value: lambda v: {**v, key: value})(key, value)
            for key, value in (
                ("batch_id", "wrong"),
                ("generation_id", "wrong"),
                ("node_id", "wrong"),
                ("fence", 8),
                ("protocol_version", "v2"),
                ("request_body_sha256", "0" * 64),
                ("request_credential_id", "wrong"),
                ("signing_credential_id", "wrong"),
                ("committed_through_sequence", "1"),
                ("committed_through_sequence", True),
                ("committed_through_sequence", -1),
            )
        ],
    ]
    for mutate in mutations:
        response = ack_response("batch", body, assignment=assignment, mutate=mutate)
        assert sender._verify_ack(response, "batch", body) is None
    valid = ack_response("batch", body, assignment=assignment, as_reader=True, body_as_text=True)
    assert sender._verify_ack(valid, "batch", body)["committed_through_sequence"] == 1
    spaced = ack_response("batch", body, assignment=assignment)
    parsed = json.loads(spaced.body)
    spaced.body = json.dumps(parsed, indent=1).encode()
    spaced.headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(spaced.body).hexdigest()
    assert sender._verify_ack(spaced, "batch", body) is None
    invalid_utf8 = ack_response("batch", body, assignment=assignment)
    invalid_utf8.body = b"\xff"
    invalid_utf8.headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(invalid_utf8.body).hexdigest()
    assert sender._verify_ack(invalid_utf8, "batch", body) is None


def test_sender_bounds_the_response_read_and_refuses_overflow(sender_setup):
    store, assignment, add, _states = sender_setup
    event = add(1)
    sender = make_sender(store, assignment, lambda *_: None)
    body = sender._body("batch", [event])
    valid = ack_response("batch", body, assignment=assignment, as_reader=True)
    # A correctly sized reader yields a verifiable ACK.
    assert sender._verify_ack(valid, "batch", body)["committed_through_sequence"] == 1
    # An oversized reader is only read up to the bound; the overflow never parses as an ACK.
    big = ack_response("batch", body, assignment=assignment, as_reader=True)
    raw = b"x" * 8192
    big.read = lambda size=-1: raw if size is None or size < 0 else raw[:size]
    big.headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(raw).hexdigest()
    assert sender._verify_ack(big, "batch", body) is None
    # The bounded reader must never request an unbounded amount.
    seen = {}

    def bounded(size=-1):
        seen["size"] = size
        return b"{}"

    spy = ack_response("batch", body, assignment=assignment)
    del spy.body
    spy.read = bounded
    spy.headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(b"{}").hexdigest()
    assert sender._verify_ack(spy, "batch", body) is None
    assert 0 < seen["size"] <= 4097


def test_sender_signed_headers_match_shared_pure_helper(sender_setup):
    from sensors.sensor_v1_transport import sign_request_headers

    store, assignment, add, _states = sender_setup
    add(1)
    sender = make_sender(store, assignment, lambda *_: None)
    batch_id, _events, body = sender._batch()
    headers = sender._signed_headers(batch_id, body)
    reference = sign_request_headers(
        body_bytes=body,
        path=PATH,
        credential_id=sender.credential_id,
        node_id=sender.node_id,
        batch_id=batch_id,
        generation_id=sender._envelope["generation_id"],
        fence=str(sender._envelope["fence"]),
        timestamp="1234",
        nonce="0" * 64,
        secret=SECRET,
    )
    assert headers == reference


@pytest.mark.parametrize("credential,node", [("bad id", "node"), ("credential", "bad id")])
def test_sender_rejects_invalid_identity(sender_setup, credential, node):
    store, assignment, *_ = sender_setup
    with pytest.raises(ValueError, match="identity"):
        SensorOutboxSender(store, "url", credential, node, SECRET, assignment)


@pytest.mark.parametrize(
    "events,size", [(0, 1), (MAX_EVENTS + 1, 1), (1, 0), (1, MAX_BODY_BYTES + 1)]
)
def test_sender_rejects_invalid_bounds(sender_setup, events, size):
    store, assignment, *_ = sender_setup
    with pytest.raises(ValueError, match="bounds"):
        SensorOutboxSender(
            store,
            "url",
            "credential",
            "node",
            SECRET,
            assignment,
            max_events=events,
            max_body_bytes=size,
        )


def test_defaults_flat_import_and_default_transport_without_network(sender_setup):
    store, assignment, *_ = sender_setup
    sender = SensorOutboxSender(store, "https://server/", "credential", "node", SECRET, assignment)
    assert sender.active_signer_id == "credential"
    assert sender.active_signer_secret == SECRET
    assert isinstance(sender.clock(), float)
    assert len(sender.nonce_factory()) == 64
    assert len(sender.batch_id_factory()) == 32
    fake = SimpleNamespace(status=200)
    with patch("urllib.request.urlopen", return_value=fake) as urlopen:
        assert sender._transport("POST", "https://server/x", {"A": "b"}, b"{}", 3) is fake
        request = urlopen.call_args.args[0]
        assert request.method == "POST" and request.headers["Content-type"] == "application/json"
    store.connect(store.db_path).close()
    spec = importlib.util.spec_from_file_location(
        "sensor_outbox_sender_flat", "sensors/sensor_outbox_sender.py"
    )
    module = importlib.util.module_from_spec(spec)
    with patch.object(sys, "path", ["sensors", *sys.path]):
        spec.loader.exec_module(module)
    assert module.PATH == PATH
