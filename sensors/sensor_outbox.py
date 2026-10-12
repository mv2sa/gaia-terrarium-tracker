"""Dormant transactional sensor outbox stored beside local sensor samples."""

import json
import math
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from zoneinfo import available_timezones

try:
    from sensor_event_payload import hash_sensor_payload
except ImportError:  # imported as part of the sensors package
    from sensors.sensor_event_payload import hash_sensor_payload

_MACHINE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_ISO_INSTANT = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
# tzdata ships these, and ZoneInfo loads them, but they are not zone identifiers Intl accepts.
_NON_IANA_ZONES = frozenset({"localtime", "Factory", "posixrules"})
_ZONE_CACHE = []
_ROW_OVERHEAD_BYTES = 768
_GAP_METADATA_BYTES = 512
_MAX_COALESCE_ROWS = 32
# One bounded coalesce can dirty at most one table and one delivery-index leaf per deleted row.
# Add two B-tree parent pages per tree, one marker table/index leaf each, two gap-metadata
# table/index pages, and one transaction/header page. WAL and checkpoint each need that bound.
_BTREE_DEPTH = 4
_COALESCE_DIRTY_PAGES = (2 * _MAX_COALESCE_ROWS) + (5 * _BTREE_DEPTH) + 2


def _iana_zones():
    # available_timezones() walks the tzdata tree, so resolve it once per process.
    if not _ZONE_CACHE:
        _ZONE_CACHE.append(available_timezones())
    return _ZONE_CACHE[0]
_ASSIGNMENT_FIELDS = (
    "producer_id", "generation_id", "terrarium_id", "label",
    "config_revision_id", "calibration_revision_id",
)


class SensorOutboxError(ValueError):
    """Raised when capture cannot safely enter the durable outbox."""


class SensorOutboxHardCapError(SensorOutboxError):
    """Raised when the logical quota cannot even retain a durable gap marker."""


class SensorOutboxStore:
    """SQLite-backed event capture with durable per-generation sequences."""

    def __init__(self, db_path, provisioning_gate, *, clock=None, connect=None,
                 quota_bytes=None, reserve_bytes=707840):
        self.db_path = db_path
        self.provisioning_gate = provisioning_gate
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.connect = connect or sqlite3.connect
        probe = self.connect(self.db_path)
        try:
            self.page_size = probe.execute("PRAGMA page_size").fetchone()[0]
        finally:
            probe.close()
        if quota_bytes is not None and (isinstance(quota_bytes, bool) or not isinstance(quota_bytes, int) or quota_bytes <= 0):
            raise ValueError("quota_bytes must be a positive integer")
        if isinstance(reserve_bytes, bool) or not isinstance(reserve_bytes, int) or reserve_bytes <= 0:
            raise ValueError("reserve_bytes must be a positive integer")
        if reserve_bytes < self.minimum_reserve_bytes(self.page_size):
            raise ValueError("reserve_bytes cannot persist a worst-case gap marker")
        if quota_bytes is not None and reserve_bytes >= quota_bytes:
            raise ValueError("reserve_bytes must be smaller than quota_bytes")
        self.quota_bytes = quota_bytes
        self.reserve_bytes = reserve_bytes

    @staticmethod
    def minimum_reserve_bytes(page_size=4096):
        """Conservative marker plus twice bounded dirty pages (WAL and checkpoint)."""
        worst_marker_json = 2048  # Four 64-code-point UTF-8 fields plus the fixed envelope.
        return worst_marker_json + _ROW_OVERHEAD_BYTES + _GAP_METADATA_BYTES + (2 * _COALESCE_DIRTY_PAGES * page_size)

    def _connection(self):
        connection = self.connect(self.db_path)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    def ensure_capacity(self, required_bytes):
        if self.quota_bytes is None:
            return
        while True:
            database = self._connection()
            try:
                database.execute("BEGIN IMMEDIATE")
                if self._buffered_bytes(database) + required_bytes <= self.quota_bytes - self.reserve_bytes:
                    database.commit()
                    return
                scopes = database.execute("SELECT DISTINCT producer_id,generation_id FROM sensor_outbox WHERE delivery_state='unsent' AND event_type='reading'").fetchall()
                database.commit()
            finally:
                database.close()
            if self._try_scopes(scopes):
                continue
            database = self._connection()
            try:
                database.execute("BEGIN IMMEDIATE")
                fresh_scopes = database.execute("SELECT DISTINCT producer_id,generation_id FROM sensor_outbox WHERE delivery_state='unsent' AND event_type='reading'").fetchall()
                database.commit()
            finally:
                database.close()
            if fresh_scopes != scopes and self._try_scopes(fresh_scopes):
                continue
            raise SensorOutboxHardCapError("Outbox hard cap: no bounded coalesce can reduce usage.")

    def _try_scopes(self, scopes):
        for scope in scopes:
            database = self._connection()
            try:
                database.execute("BEGIN IMMEDIATE")
                before = self._buffered_bytes(database)
                changed = self._coalesce_one_run(database, *scope)
                after = self._buffered_bytes(database)
                if changed and after < before:
                    database.commit()
                    return True
                database.rollback()
            finally:
                database.close()
        return False

    def abort_reserved(self, producer_id, generation_id, sequence, *, connection=None):
        """Promote an explicitly abandoned reservation to an ordinary local-storage gap."""
        with self._transaction(connection) as database:
            database.execute(
                "UPDATE sensor_outbox SET delivery_state='unsent' "
                "WHERE producer_id=? AND generation_id=? AND sequence=? AND delivery_state='reserved'",
                (producer_id, generation_id, sequence),
            )

    def initialize(self, connection=None):
        owns = connection is None
        database = connection or self._connection()
        try:
            database.executescript("""
                CREATE TABLE IF NOT EXISTS sensor_outbox_sequences (
                    producer_id TEXT NOT NULL,
                    generation_id TEXT NOT NULL,
                    last_sequence INTEGER NOT NULL CHECK(last_sequence >= 0),
                    PRIMARY KEY (producer_id, generation_id)
                );
                CREATE TABLE IF NOT EXISTS sensor_outbox (
                    producer_id TEXT NOT NULL,
                    generation_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL CHECK(sequence > 0),
                    payload_hash TEXT NOT NULL,
                    event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker','gap_marker')),
                    event_json TEXT NOT NULL,
                    acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)),
                    delivery_state TEXT NOT NULL DEFAULT 'unsent'
                        CHECK(delivery_state IN ('reserved','unsent','in_flight','acknowledged')),
                    PRIMARY KEY (producer_id, generation_id, sequence)
                );
                CREATE TABLE IF NOT EXISTS sensor_outbox_gap_metadata (
                    producer_id TEXT NOT NULL,
                    generation_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    first_observed_at_utc TEXT NOT NULL,
                    last_observed_at_utc TEXT NOT NULL,
                    observation_count INTEGER NOT NULL CHECK(observation_count > 0),
                    PRIMARY KEY (producer_id, generation_id, sequence)
                );
            """)
            columns = {row[1] for row in database.execute("PRAGMA table_info(sensor_outbox)")}
            if "delivery_state" not in columns:
                database.execute(
                    "ALTER TABLE sensor_outbox ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'unsent' "
                    "CHECK(delivery_state IN ('reserved','unsent','in_flight','acknowledged'))"
                )
            database.execute(
                "UPDATE sensor_outbox SET delivery_state='acknowledged' WHERE acknowledged=1"
            )
            database.execute(
                "UPDATE sensor_outbox SET delivery_state='unsent' WHERE delivery_state='reserved'"
            )
            database.execute(
                "CREATE INDEX IF NOT EXISTS idx_sensor_outbox_delivery "
                "ON sensor_outbox(delivery_state,producer_id,generation_id,sequence)"
            )
            if owns:
                database.commit()
        finally:
            if owns:
                database.close()

    @contextmanager
    def _transaction(self, connection):
        owns = connection is None
        database = connection or self._connection()
        try:
            if owns:
                database.execute("BEGIN IMMEDIATE")
            yield database
            if owns:
                database.commit()
        except Exception:
            if owns:
                database.rollback()
            raise
        finally:
            if owns:
                database.close()

    @staticmethod
    def _assignment(assignment):
        if not isinstance(assignment, dict):
            raise SensorOutboxError("Assignment is invalid.")
        for field in _ASSIGNMENT_FIELDS:
            value = assignment.get(field)
            machine = field in {"producer_id", "generation_id", "config_revision_id", "calibration_revision_id"}
            if not isinstance(value, str) or not value or len(value) > 64 or (machine and not _MACHINE_ID.fullmatch(value)):
                raise SensorOutboxError("Assignment is invalid.")
        return assignment

    def _observed_at(self, value):
        if value is None:
            current = self.clock()
            if not isinstance(current, datetime):
                raise SensorOutboxError("Clock did not return a datetime.")
            value = current.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if not isinstance(value, str) or not _ISO_INSTANT.fullmatch(value):
            raise SensorOutboxError("Observation timestamp is invalid.")
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError as error:
            raise SensorOutboxError("Observation timestamp is invalid.") from error
        return value

    @staticmethod
    def _timezone(value):
        if not isinstance(value, str) or not value or len(value) > 64:
            raise SensorOutboxError("Source timezone is invalid.")
        # ZoneInfo alone is too permissive: it accepts tzdata specials such as "localtime" and
        # "Factory" that Node's Intl.DateTimeFormat rejects, so an event carrying one would be
        # buffered here and then refused whole-batch by the server, stalling delivery. Accepting
        # only real IANA identifiers, minus those specials, is deliberately stricter than the
        # server — over-rejecting fails closed at capture, under-rejecting strands telemetry.
        if value in _NON_IANA_ZONES or value not in _iana_zones():
            raise SensorOutboxError("Source timezone is invalid.")
        return value

    @staticmethod
    def _text(value, field):
        if not isinstance(value, str) or not value or len(value) > 64:
            raise SensorOutboxError(f"{field} is invalid.")
        return value

    @staticmethod
    def _number(value, field):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise SensorOutboxError(f"{field} is invalid.")
        return value

    @staticmethod
    def _logical_bytes(event_json):
        return len(event_json.encode("utf-8"))

    def _buffered_bytes(self, database, *_scope):
        return database.execute(
            "SELECT COALESCE(SUM(length(CAST(event_json AS BLOB)) + length(producer_id) + "
            "length(generation_id) + length(payload_hash) + length(event_type) + ?), 0) + "
            "(SELECT COUNT(*) * ? FROM sensor_outbox_gap_metadata m WHERE EXISTS "
            "(SELECT 1 FROM sensor_outbox o WHERE o.producer_id=m.producer_id AND "
            "o.generation_id=m.generation_id AND o.sequence=m.sequence "
            "AND o.acknowledged=0)) FROM sensor_outbox "
            "WHERE acknowledged=0",
            (_ROW_OVERHEAD_BYTES, _GAP_METADATA_BYTES),
        ).fetchone()[0]

    def _coalesce_one_run(self, database, producer_id, generation_id):
        """Replace the first contiguous pending reading run with its gap marker."""
        has_seals = database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_generation_seals'").fetchone()
        if has_seals and database.execute("SELECT 1 FROM sensor_generation_seals WHERE producer_id=? AND generation_id=?", (producer_id, generation_id)).fetchone():
            return False
        has_map = database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_capture_assignments'").fetchone()
        if has_map and database.execute("SELECT 1 FROM sensor_capture_assignments WHERE producer_id=? AND generation_id=? AND slot='active'", (producer_id, generation_id)).fetchone():
            return False
        rows = database.execute(
            "SELECT sequence,event_json FROM sensor_outbox "
            "WHERE producer_id=? AND generation_id=? AND delivery_state='unsent' "
            "ORDER BY sequence",
            (producer_id, generation_id),
        ).fetchall()
        run = []
        for sequence, event_json in rows:
            event = json.loads(event_json)
            if event["event_type"] != "reading" or (run and sequence != run[-1][0] + 1):
                if run:
                    break
                continue
            run.append((sequence, event))
            if len(run) == _MAX_COALESCE_ROWS:
                break
        if not run:
            return False
        first, last = run[0][1], run[-1][1]
        marker = self._gap_event(first, run[0][0], run[-1][0], first, "outbox_quota")
        database.executemany(
            "DELETE FROM sensor_outbox WHERE producer_id=? AND generation_id=? AND sequence=?",
            [(producer_id, generation_id, item[0]) for item in run],
        )
        self._insert_gap(database, marker, last["observed_at_utc"], len(run))
        return True

    @staticmethod
    def _gap_event(assignment, sequence, range_end, source, reason):
        marker = {key: assignment[key] for key in _ASSIGNMENT_FIELDS}
        marker.update({key: source[key] for key in (
            "observed_at_utc", "original_timestamp", "source_timezone",
        )})
        marker.update({"sequence": sequence, "event_type": "gap_marker",
                       "gap_range_end": range_end, "gap_reason": reason})
        marker["payload_hash"] = hash_sensor_payload(marker)
        return marker

    @staticmethod
    def _insert_gap(database, marker, last_observed, count, *, state="unsent"):
        event_json = json.dumps(marker, ensure_ascii=False, separators=(",", ":"))
        database.execute(
            "INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json,acknowledged,delivery_state) VALUES (?,?,?,?,?,?,0,?)",
            (marker["producer_id"], marker["generation_id"], marker["sequence"],
             marker["payload_hash"], "gap_marker", event_json, state),
        )
        database.execute(
            "INSERT INTO sensor_outbox_gap_metadata VALUES (?,?,?,?,?,?)",
            (marker["producer_id"], marker["generation_id"], marker["sequence"],
             marker["observed_at_utc"], last_observed, count),
        )

    @classmethod
    def _row_bytes(cls, event_json, producer_id, generation_id, event_type, *, gap=False):
        return (cls._logical_bytes(event_json) + len(producer_id.encode())
                + len(generation_id.encode()) + 64 + len(event_type.encode())
                + _ROW_OVERHEAD_BYTES + ( _GAP_METADATA_BYTES if gap else 0))

    def mark_in_flight(self, producer_id, generation_id, sequences, *, connection=None):
        """Mark rows as handed to a sender and therefore permanently non-coalescible."""
        with self._transaction(connection) as database:
            database.executemany(
                "UPDATE sensor_outbox SET delivery_state='in_flight' "
                "WHERE producer_id=? AND generation_id=? AND sequence=? AND delivery_state='unsent'",
                [(producer_id, generation_id, sequence) for sequence in sequences],
            )

    def mark_acknowledged(self, producer_id, generation_id, through_sequence, *, connection=None):
        """Commit only the durable rows covered by a verified server ACK."""
        with self._transaction(connection) as database:
            database.execute(
                "UPDATE sensor_outbox SET delivery_state='acknowledged', acknowledged=1 "
                "WHERE producer_id=? AND generation_id=? AND sequence<=? "
                "AND delivery_state='in_flight'",
                (producer_id, generation_id, through_sequence),
            )

    @staticmethod
    def _next_sequence(database, producer_id, generation_id):
        database.execute(
            "INSERT OR IGNORE INTO sensor_outbox_sequences(producer_id,generation_id,last_sequence) VALUES (?,?,0)",
            (producer_id, generation_id),
        )
        database.execute(
            "UPDATE sensor_outbox_sequences SET last_sequence=last_sequence+1 WHERE producer_id=? AND generation_id=?",
            (producer_id, generation_id),
        )
        return database.execute(
            "SELECT last_sequence FROM sensor_outbox_sequences WHERE producer_id=? AND generation_id=?",
            (producer_id, generation_id),
        ).fetchone()[0]

    def _capture_many(self, assignment, config_bytes, calibration_bytes, event_fields, *, connection=None):
        assignment = self._assignment(assignment)
        required = 0
        for fields in event_fields:
            if not self.provisioning_gate(assignment, config_bytes, calibration_bytes):
                raise SensorOutboxError("Assignment is not provisioned.")
            provisional = {
                "producer_id": assignment["producer_id"], "generation_id": assignment["generation_id"],
                "sequence": 9007199254740991, **fields, "terrarium_id": assignment["terrarium_id"],
                "label": assignment["label"], "config_revision_id": assignment["config_revision_id"],
                "calibration_revision_id": assignment["calibration_revision_id"],
                "payload_hash": "0" * 64,
            }
            encoded = json.dumps(provisional, ensure_ascii=False, separators=(",", ":"))
            required += self._row_bytes(encoded, assignment["producer_id"], assignment["generation_id"],
                                        fields["event_type"])
        self.ensure_capacity(required)
        owned = self._connection()
        reserved = []
        try:
            owned.execute("BEGIN IMMEDIATE")
            for fields in event_fields:
                sequence = self._next_sequence(owned, assignment["producer_id"], assignment["generation_id"])
                placeholder = self._gap_event(assignment, sequence, sequence, fields, "local_storage")
                self._insert_gap(owned, placeholder, fields["observed_at_utc"], 1, state="reserved")
                reserved.append((sequence, fields))
            owned.commit()
            owned.close()
            owned = None
            with self._transaction(connection) as database:
                events = []
                for sequence, fields in reserved:
                    event = {
                        "producer_id": assignment["producer_id"], "generation_id": assignment["generation_id"],
                        "sequence": sequence, **fields, "terrarium_id": assignment["terrarium_id"],
                        "label": assignment["label"], "config_revision_id": assignment["config_revision_id"],
                        "calibration_revision_id": assignment["calibration_revision_id"],
                    }
                    payload_hash = hash_sensor_payload(event)
                    event["payload_hash"] = payload_hash
                    event_json = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
                    database.execute(
                        "DELETE FROM sensor_outbox_gap_metadata WHERE producer_id=? AND generation_id=? AND sequence=?",
                        (assignment["producer_id"], assignment["generation_id"], sequence),
                    )
                    database.execute(
                        "DELETE FROM sensor_outbox WHERE producer_id=? AND generation_id=? AND sequence=?",
                        (assignment["producer_id"], assignment["generation_id"], sequence),
                    )
                    database.execute(
                        "INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json,acknowledged,delivery_state) VALUES (?,?,?,?,?,?,0,'unsent')",
                         (assignment["producer_id"], assignment["generation_id"], sequence, payload_hash,
                          event["event_type"], event_json),
                    )
                    events.append(event)
        finally:
            if owned is not None:
                owned.close()
        return events

    def _capture(self, assignment, config_bytes, calibration_bytes, event_fields, *, connection=None):
        return self._capture_many(assignment, config_bytes, calibration_bytes, [event_fields],
                                  connection=connection)[0]

    def capture_readings(self, assignment, config_bytes, calibration_bytes, readings, *, connection=None):
        """Reserve and capture all scalar metrics from one probe as one caller transaction."""
        fields = [self._reading_fields(**reading) for reading in readings]
        return self._capture_many(assignment, config_bytes, calibration_bytes, fields,
                                   connection=connection)

    def prepare_mapped(self, assignment, config_bytes, calibration_bytes, event_fields):
        """Validate and reserve logical capacity before the caller opens its atomic map transaction."""
        assignment = self._assignment(assignment)
        if not self.provisioning_gate(assignment, config_bytes, calibration_bytes):
            raise SensorOutboxError("Assignment is not provisioned.")
        fields = [self._reading_fields(**item) if "raw_value" in item else item for item in event_fields]
        required = 0
        for item in fields:
            provisional = {"producer_id": assignment["producer_id"], "generation_id": assignment["generation_id"],
                           "sequence": 9007199254740991, **item, "terrarium_id": assignment["terrarium_id"],
                           "label": assignment["label"], "config_revision_id": assignment["config_revision_id"],
                           "calibration_revision_id": assignment["calibration_revision_id"], "payload_hash": "0" * 64}
            required += self._row_bytes(json.dumps(provisional, ensure_ascii=False, separators=(",", ":")), assignment["producer_id"], assignment["generation_id"], item["event_type"])
        self.ensure_capacity(required)
        return assignment, fields, required

    def capture_prepared_mapped(self, database, sample_id, assignment, fields, projections, required):
        """Insert final events and map rows in the caller's sample transaction; no placeholder survives."""
        if len(fields) != len(projections):
            raise SensorOutboxError("Mapped projection count is invalid.")
        pointer = database.execute("SELECT producer_id,generation_id,fence,config_revision_id,calibration_revision_id FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'", (assignment["terrarium_id"], assignment["label"])).fetchone()
        expected = (assignment["producer_id"], assignment["generation_id"], assignment["fence"], assignment["config_revision_id"], assignment["calibration_revision_id"])
        if not pointer or tuple(pointer) != expected:
            raise SensorOutboxError("Mapped active assignment changed before capture commit.")
        if database.execute("SELECT 1 FROM sensor_generation_seals WHERE producer_id=? AND generation_id=?", expected[:2]).fetchone():
            raise SensorOutboxError("Mapped generation is sealed.")
        if self.quota_bytes is not None and self._buffered_bytes(database) + required > self.quota_bytes - self.reserve_bytes:
            raise SensorOutboxHardCapError("Outbox hard cap before mapped capture commit.")
        events = []
        for item, projection in zip(fields, projections):
            sequence = self._next_sequence(database, assignment["producer_id"], assignment["generation_id"])
            event = {"producer_id": assignment["producer_id"], "generation_id": assignment["generation_id"],
                     "sequence": sequence, **item, "terrarium_id": assignment["terrarium_id"],
                     "label": assignment["label"], "config_revision_id": assignment["config_revision_id"],
                     "calibration_revision_id": assignment["calibration_revision_id"]}
            event["payload_hash"] = hash_sensor_payload(event)
            database.execute("INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
                             (assignment["producer_id"], assignment["generation_id"], sequence,
                              event["payload_hash"], event["event_type"],
                              json.dumps(event, ensure_ascii=False, separators=(",", ":"))))
            database.execute("INSERT INTO sensor_sample_event_map VALUES (?,?,?,?,?,?,?)",
                             (sample_id, projection, assignment["producer_id"], assignment["generation_id"],
                              sequence, event["payload_hash"], event["event_type"]))
            events.append(event)
        return events

    def _reading_fields(self, *, observed_at_utc=None, original_timestamp, source_timezone,
                        raw_value, raw_unit, calibrated_value, calibrated_unit):
        return {
            "event_type": "reading", "observed_at_utc": self._observed_at(observed_at_utc),
            "original_timestamp": self._text(original_timestamp, "original_timestamp"),
            "source_timezone": self._timezone(source_timezone),
            "raw_value": self._number(raw_value, "raw_value"), "raw_unit": self._text(raw_unit, "raw_unit"),
            "calibrated_value": self._number(calibrated_value, "calibrated_value"),
            "calibrated_unit": self._text(calibrated_unit, "calibrated_unit"),
        }

    def capture_reading(self, assignment, config_bytes, calibration_bytes, *, observed_at_utc=None,
                        original_timestamp, source_timezone, raw_value, raw_unit,
                        calibrated_value, calibrated_unit, connection=None):
        fields = self._reading_fields(observed_at_utc=observed_at_utc,
                                      original_timestamp=original_timestamp,
                                      source_timezone=source_timezone, raw_value=raw_value,
                                      raw_unit=raw_unit, calibrated_value=calibrated_value,
                                      calibrated_unit=calibrated_unit)
        return self._capture(assignment, config_bytes, calibration_bytes, fields, connection=connection)

    def capture_heater_marker(self, assignment, config_bytes, calibration_bytes, *, observed_at_utc=None,
                              original_timestamp, source_timezone, heater_state, heater_reason,
                              connection=None):
        fields = {
            "event_type": "heater_marker", "observed_at_utc": self._observed_at(observed_at_utc),
            "original_timestamp": self._text(original_timestamp, "original_timestamp"),
            "source_timezone": self._timezone(source_timezone),
            "heater_state": self._text(heater_state, "heater_state"),
            "heater_reason": self._text(heater_reason, "heater_reason"),
        }
        return self._capture(assignment, config_bytes, calibration_bytes, fields, connection=connection)
