"""Bounded, fail-closed sender for the transactional sensor outbox.

This module is deliberately independent of acquisition.  The caller may run
``send_once`` from a scheduler or a dedicated thread; transport, time, and
database access are injectable and no work is performed at import time.
"""

import hashlib
import json
import os
import re
import time
import uuid
import logging
from urllib.error import HTTPError

try:
    from .sensor_outbox import SensorOutboxStore
    from .sensor_v1_transport import HostileAckError, sign_request_headers, verify_ack
except ImportError:
    from sensor_outbox import SensorOutboxStore
    from sensor_v1_transport import HostileAckError, sign_request_headers, verify_ack

PATH = "/api/node/v1/sensor-batches"
MAX_EVENTS = 256
MAX_BODY_BYTES = 1024 * 1024
_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
LOGGER = logging.getLogger(__name__)


# HostileAckError is defined once in the shared v1 transport codec and re-exported here for callers
# that import it from the sender module.
class SensorSenderUnavailable(RuntimeError):
    """The D2-owned terminal-fault table is unavailable or incompatible."""

class TerminalFaultConflict(RuntimeError):
    """An immutable terminal fault already exists with different contents."""


class SensorOutboxSender:
    """Send at most one bounded batch and acknowledge only a verified ACK."""

    def __init__(self, store: SensorOutboxStore, base_url, credential_id, node_id, secret,
                 assignment, *, transport=None, clock=None, nonce_factory=None,
                 batch_id_factory=None, active_signer_id=None, active_signer_secret=None,
                 max_events=MAX_EVENTS, max_body_bytes=MAX_BODY_BYTES):
        self.store = store
        self.base_url = base_url.rstrip("/")
        self.credential_id, self.node_id, self.secret = credential_id, node_id, secret
        self.active_signer_id = active_signer_id or credential_id
        self.active_signer_secret = active_signer_secret or secret
        self.assignment = assignment
        self._envelope = dict(assignment)
        self.transport = transport or self._transport
        self.clock = clock or time.time
        self.nonce_factory = nonce_factory or (lambda: os.urandom(32).hex())
        self.batch_id_factory = batch_id_factory or (lambda: uuid.uuid4().hex)
        self.max_events, self.max_body_bytes = max_events, max_body_bytes
        if not _ID.fullmatch(credential_id) or not _ID.fullmatch(node_id):
            raise ValueError("Invalid sender identity")
        if max_events < 1 or max_events > MAX_EVENTS or max_body_bytes < 1 or max_body_bytes > MAX_BODY_BYTES:
            raise ValueError("Sender bounds exceed protocol limits")

    def _rows(self, connection):
        producer, generation = self._envelope["producer_id"], self._envelope["generation_id"]
        return connection.execute(
            "SELECT sequence,event_json FROM sensor_outbox "
            "WHERE producer_id=? AND generation_id=? AND delivery_state IN ('unsent','in_flight') "
            "ORDER BY sequence LIMIT ?", (producer, generation, self.max_events)).fetchall()

    def _sealed_limit(self):
        """Return the closing bound, when this sender is draining a sealed envelope."""
        return self._envelope.get("final_sequence")

    def _terminal_fault(self, connection, sequence, reason, event_json):
        """Retain a bad row and record a typed, durable terminal fault.

        D2 owns the eventual fault consumer.  Keeping this side table separate is
        intentional: V1 databases have a CHECK constraint on delivery_state and
        must not be rewritten merely because a generation was sealed.
        """
        columns = [row[1] for row in connection.execute("PRAGMA table_info(sensor_outbox_terminal_faults)")]
        expected_columns = ["producer_id", "generation_id", "sequence", "fault_code", "event_bytes", "event_sha256"]
        if columns != expected_columns:
            raise SensorSenderUnavailable("sensor_outbox_terminal_faults is unavailable")
        event_bytes = event_json.encode("utf-8") if isinstance(event_json, str) else bytes(event_json)
        expected = (self._envelope["producer_id"], self._envelope["generation_id"], sequence,
                    reason, event_bytes, hashlib.sha256(event_bytes).hexdigest())
        try:
            row = connection.execute(
                "SELECT producer_id,generation_id,sequence,fault_code,event_bytes,event_sha256 FROM sensor_outbox_terminal_faults "
                "WHERE producer_id=? AND generation_id=? AND sequence=?", expected[:3]).fetchone()
            if row is not None:
                if tuple(row) != expected:
                    raise TerminalFaultConflict("conflicting immutable sensor terminal fault")
                return
            connection.execute("INSERT INTO sensor_outbox_terminal_faults "
                               "(producer_id,generation_id,sequence,fault_code,event_bytes,event_sha256) VALUES (?,?,?,?,?,?)", expected)
        except TerminalFaultConflict:
            raise
        except Exception as error:
            raise SensorSenderUnavailable("sensor_outbox_terminal_faults is unavailable") from error

    def _body(self, batch_id, events):
        fields = (("batch_id", batch_id), ("node_id", self.node_id),
                  ("producer_id", self._envelope["producer_id"]),
                  ("generation_id", self._envelope["generation_id"]),
                  ("fence", self._envelope["fence"]),
                  ("terrarium_id", self._envelope["terrarium_id"]),
                  ("label", self._envelope["label"]),
                  ("events", events))
        return json.dumps(dict(fields), ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _batch(self):
        connection = self.store.connect(self.store.db_path)
        try:
            connection.execute("BEGIN IMMEDIATE")
            rows = self._rows(connection)
            if not rows:
                connection.commit()
                return None
            batch_id = self.batch_id_factory()
            events = []
            expected = None
            for sequence, event_json in rows:
                try:
                    event = json.loads(event_json)
                except (UnicodeDecodeError, json.JSONDecodeError, TypeError):
                    self._terminal_fault(connection, sequence, "SENSOR_OUTBOX_INVALID_EVENT_JSON", event_json)
                    continue
                if not isinstance(event, dict):
                    self._terminal_fault(connection, sequence, "SENSOR_OUTBOX_INVALID_EVENT_JSON", event_json)
                    continue
                range_end = event.get("gap_range_end", sequence)
                if (isinstance(range_end, bool) or not isinstance(range_end, int)
                        or range_end < sequence):
                    self._terminal_fault(connection, sequence, "SENSOR_OUTBOX_INVALID_GAP_RANGE", event_json)
                    continue
                if self._sealed_limit() is not None and (sequence > self._sealed_limit() or range_end > self._sealed_limit()):
                    self._terminal_fault(connection, sequence, "SENSOR_OUTBOX_ABOVE_FINAL_SEQUENCE", event_json)
                    continue
                try:
                    self._validate_event(event, sequence)
                except ValueError:
                    self._terminal_fault(connection, sequence, "SENSOR_OUTBOX_ENVELOPE_MISMATCH", event_json)
                    continue
                if expected is not None and sequence != expected:
                    break
                candidate = events + [event]
                if len(self._body(batch_id, candidate)) > self.max_body_bytes:
                    break
                events.append(event)
                expected = range_end + 1
            if not events:
                connection.commit()
                return None
            self.store.mark_in_flight(
                self._envelope["producer_id"], self._envelope["generation_id"],
                [event["sequence"] for event in events], connection=connection)
            connection.commit()
            return batch_id, events, self._body(batch_id, events)
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def _validate_event(self, event, sequence):
        """Validate retained JSON against the immutable assignment envelope."""
        if self._sealed_limit() is None:
            return
        fields = ("producer_id", "generation_id", "terrarium_id", "label",
                  "config_revision_id", "calibration_revision_id")
        for field in fields:
            if event.get(field) != self._envelope.get(field):
                raise ValueError("Retained event does not match sealed assignment envelope")
        if event.get("sequence") != sequence:
            raise ValueError("Retained event sequence mismatch")

    def _signed_headers(self, batch_id, body):
        """Choose the clock and nonce ONCE, then delegate to the shared pure request signer."""
        return sign_request_headers(
            body_bytes=body,
            path=PATH,
            credential_id=self.credential_id,
            node_id=self.node_id,
            batch_id=batch_id,
            generation_id=self._envelope["generation_id"],
            fence=str(self._envelope["fence"]),
            timestamp=str(int(self.clock())),
            nonce=self.nonce_factory(),
            secret=self.secret,
        )

    def _verify_ack(self, response, batch_id, body):
        """Verify an ACK through the shared pure v1 codec; never mutate delivery state here.

        The exact transmitted request body ``body`` binds the ACK's ``request_body_sha256``. The
        production path is the default; the isolated recovery plane passes its own path to the same
        helper rather than instantiating a sender or invoking ``send_once``.

        The response is read with an explicit 4 KiB + 1 bound so an unbounded/hostile response can
        never be fully buffered; a body that exceeds the ACK quota is refused before hash/parse.
        """
        raw = self._read_bounded(response)
        return verify_ack(
            raw,
            response.headers,
            body,
            path=PATH,
            batch_id=batch_id,
            node_id=self.node_id,
            generation_id=self._envelope["generation_id"],
            fence=self._envelope["fence"],
            request_credential_id=self.credential_id,
            signer_credential_id=self.active_signer_id,
            signer_secret=self.active_signer_secret,
        )

    @staticmethod
    def _read_bounded(response):
        """Read at most MAX_BODY_BYTES + 1 ACK bytes; refill from a reader/.read if needed."""
        limit = 4096
        if hasattr(response, "read"):
            raw = response.read(limit + 1)
        else:
            raw = response.body
        raw = raw if isinstance(raw, bytes) else raw.encode("utf-8")
        return raw

    def send_once(self):
        batch = self._batch()
        if batch is None:
            return False
        batch_id, events, body = batch
        try:
            response = self.transport("POST", self.base_url + PATH,
                                      self._signed_headers(batch_id, body), body, 30)
            if not 200 <= getattr(response, "status", 200) < 300:
                return False
            ack = self._verify_ack(response, batch_id, body)
        except HostileAckError:
            LOGGER.critical("HOSTILE sensor ACK rejected; retaining every outbox row", exc_info=True)
            raise
        except (HTTPError, OSError, TimeoutError):
            return False
        if ack is None:
            return False
        self.store.mark_acknowledged(self._envelope["producer_id"], self._envelope["generation_id"],
                                     ack["committed_through_sequence"])
        return True

    @staticmethod
    def _transport(method, url, headers, body, timeout):
        from urllib.request import Request, urlopen
        return urlopen(Request(url, data=body, headers={**headers, "Content-Type": "application/json"}, method=method), timeout=timeout)
