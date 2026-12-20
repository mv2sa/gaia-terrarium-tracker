"""Supporting helpers for sensor_daemon: I/O, probe sampling, and outbox/local history.

These functions are split out of sensor_daemon.py to keep each module within the repository's
file-size budget. They reach back into the `sensor_daemon` module (bound late via sys.modules)
for configuration constants and injectable helpers, so monkeypatching `sensor_daemon.<name>`
continues to affect every caller.
"""

import json
import logging
import os
import sqlite3
import sys
from datetime import datetime as DateTime, timezone

try:
    from sensor_buzz_status import PiMapUnavailable, read_pi_map, record_capture
    from sensor_config import filter_cached_probes, normalize_sensor_map
    from sensor_mapping import initialize_mapping
    from sensor_outbox import SensorOutboxError, SensorOutboxHardCapError
    from sensor_provisioning import ProvisioningError
except ImportError:  # pragma: no cover
    from sensors.sensor_buzz_status import PiMapUnavailable, read_pi_map, record_capture
    from sensors.sensor_config import filter_cached_probes, normalize_sensor_map
    from sensors.sensor_mapping import initialize_mapping
    from sensors.sensor_outbox import SensorOutboxError, SensorOutboxHardCapError
    from sensors.sensor_provisioning import ProvisioningError

def _get_daemon():
    mod = sys.modules.get("sensor_daemon") or sys.modules.get("sensors.sensor_daemon")
    if mod is not None:
        return mod
    main_mod = sys.modules.get("__main__")
    if main_mod is not None and hasattr(main_mod, "DB_PATH"):
        sys.modules.setdefault("sensor_daemon", main_mod)
        sys.modules.setdefault("sensors.sensor_daemon", main_mod)
        return main_mod
    try:
        import sensor_daemon as mod
    except ImportError:
        import sensors.sensor_daemon as mod
    sys.modules.setdefault("sensor_daemon", mod)
    sys.modules.setdefault("sensors.sensor_daemon", mod)
    return mod


class _DaemonProxy:
    def __getattr__(self, name):
        return getattr(_get_daemon(), name)

    def __setattr__(self, name, value):
        setattr(_get_daemon(), name, value)


daemon = _DaemonProxy()


def init_schema_tables(conn):
    """Create the narrow readings table, index, and capture-fault table (idempotent)."""
    cursor = conn.cursor()
    cursor.execute("PRAGMA journal_mode=WAL;")
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS sensor_samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            terrarium TEXT NOT NULL,
            label TEXT NOT NULL,
            temp_c REAL,
            humidity_pct REAL,
            heater_active INTEGER DEFAULT 0
        )
    """)
    cursor.execute("""
        CREATE INDEX IF NOT EXISTS idx_samples_terr_ts
        ON sensor_samples (terrarium, timestamp)
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS sensor_capture_faults (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            terrarium TEXT NOT NULL,
            label TEXT NOT NULL,
            reason TEXT NOT NULL,
            detail TEXT NOT NULL,
            resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)),
            producer_id TEXT,
            generation_id TEXT,
            config_revision_id TEXT,
            calibration_revision_id TEXT
            ,omitted_event_count INTEGER
        )
    """)
    fault_columns = {row[1] for row in cursor.execute("PRAGMA table_info(sensor_capture_faults)")}
    migrations = {
        "resolved": "INTEGER NOT NULL DEFAULT 0",
        "producer_id": "TEXT",
        "generation_id": "TEXT",
        "config_revision_id": "TEXT",
        "calibration_revision_id": "TEXT",
        "omitted_event_count": "INTEGER",
    }
    for column, declaration in migrations.items():
        if column not in fault_columns:
            cursor.execute(f"ALTER TABLE sensor_capture_faults ADD COLUMN {column} {declaration}")
    conn.commit()



def init_mapping_boundary(conn, client, sensor_map_path):
    """Activate the durable mapping boundary from the on-disk map and provisioned assignments."""
    try:
        with open(sensor_map_path, encoding="utf-8") as handle:
            raw_map = json.load(handle)
        if not isinstance(raw_map, dict) or not isinstance(raw_map.get("probes"), list) or any(not isinstance(item, dict) for item in raw_map["probes"]):
            raise ValueError("sensor map shape is invalid")
        expected_map = normalize_sensor_map(raw_map)
        # Provisioning still owns the historical scope while capture is paused.
        expected_scopes = [(item["terrarium"], item["label"]) for item in expected_map]
    except FileNotFoundError:
        expected_scopes = None
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as error:
        logging.critical("Mapping boundary not activated: malformed sensor map: %s", error)
        return
    try:
        active = client.strict_provisioned_assignments(expected_scopes) if client else ()
    except ProvisioningError as error:
        logging.critical("Mapping boundary not activated: %s", error)
        return
    if expected_scopes is None:
        expected_scopes = [(item[0]["terrarium_id"], item[0]["label"]) for item in active]
    initialize_mapping(conn, active, client.staged_assignments() if client else (), expected_scopes)



def _read_json(path, default):
    try:
        if os.path.exists(path):
            with open(path, 'r') as f:
                return json.load(f)
    except Exception as e:
        logging.error(f"Failed to read {path}: {e}")
    return default



def _write_json_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp_path = path + ".tmp"
    try:
        with open(temp_path, 'w') as f:
            json.dump(data, f, indent=2)
        os.replace(temp_path, path)
    except Exception as e:
        logging.error(f"Failed to write {path}: {e}")



def load_sensor_map():
    if daemon.CONFIG_SOURCE == "server":
        return daemon._SERVER_CONFIG.map() if daemon._SERVER_CONFIG is not None else []
    try:
        return [p for p in read_pi_map(daemon.SENSOR_MAP_PATH, strict=False) if not p.get('requires_confirmation')]
    except PiMapUnavailable:
        logging.error("Could not read the local probe assignment map.")
        return []



def seed_sensor_map_if_missing(detected_channels):
    """On first run (no map yet), seed from explicit local config if provided."""
    if os.path.exists(daemon.SENSOR_MAP_PATH):
        return
    if not daemon.is_valid_terrarium_id(daemon.DEFAULT_SEED_TERRARIUM):
        daemon._write_json_atomic(daemon.SENSOR_MAP_PATH, {"probes": []})
        logging.info(
            "No DEFAULT_SENSOR_TERRARIUM configured; created an empty sensor map. "
            "Assign probes from the dashboard."
        )
        return
    seeded = []
    for ch in sorted(detected_channels):
        if ch in daemon.DEFAULT_SEED_LABELS:
            seeded.append({
                "channel": ch,
                "terrarium": daemon.DEFAULT_SEED_TERRARIUM,
                "label": daemon.DEFAULT_SEED_LABELS[ch]
            })
    daemon._write_json_atomic(daemon.SENSOR_MAP_PATH, {"probes": seeded})
    logging.info(f"Seeded default sensor map with {len(seeded)} probe(s) at {daemon.SENSOR_MAP_PATH}")



def cycle_snapshot(effective):
    return {
        (assignment["terrarium_id"], assignment["label"]): (
            {key: value for key, value in assignment.items()
             if key not in ("slot", "config_hex", "calibration_hex")},
            bytes.fromhex(assignment["config_hex"]),
            bytes.fromhex(assignment["calibration_hex"])
        ) for assignment in effective.assignments
    }


def pi_capture_snapshot(terrarium_channels):
    """Pin the canonical generation before the hardware read, including unavailable assignments."""
    snapshot = {}
    for terrarium, entries in terrarium_channels.items():
        for entry in entries:
            label = entry["label"]
            try:
                snapshot[terrarium, label] = daemon.OUTBOX_ASSIGNMENT_PROVIDER(terrarium, label)
            except Exception as error:
                snapshot[terrarium, label] = error
    return snapshot



def get_probe_offsets(cal, terrarium, label):
    try:
        probes_cal = cal.get(terrarium, {}).get("probes", {})
        probe_cal = probes_cal.get(label, {})
        if not isinstance(probe_cal, dict):
            return 0.0, 0.0
        return float(probe_cal.get("temp_offset_c", 0.0)), float(probe_cal.get("humidity_offset_pct", 0.0))
    except Exception:
        return 0.0, 0.0



def write_latest_atomic(terrarium, data):
    # Defense-in-depth: the map is already validated, but never embed a non-slug id in a path.
    if not daemon.is_valid_terrarium_id(terrarium):
        logging.error(f"Refusing to write latest cache for invalid terrarium id: {terrarium!r}")
        return
    if daemon.CONFIG_SOURCE == 'pi' and data.get('mode') == 'cycling':
        readings = dict(data.get('probes') or {})
        if filter_cached_probes(_read_json(daemon.SENSOR_MAP_PATH, {}), terrarium, readings):
            data = {**data, 'probes': readings, 'computed': compute_metrics(readings)}
    _write_json_atomic(daemon.LATEST_PATH_TEMPLATE.format(terrarium), data)


def _record_last_read(terrarium, timestamp, readings):
    try:
        daemon.LAST_READ_TIMESTAMPS[terrarium] = timestamp
        daemon.LAST_READINGS[terrarium] = readings
    except Exception:
        pass


def write_latest_live_atomic(
    terrarium,
    readings,
    timestamp=None,
    heater_active=False,
    mode="live",
    computed=None,
):
    """Write latest cache only (no SQLite or outbox operations)."""
    if timestamp is None:
        timestamp = DateTime.now().astimezone().isoformat()
    probes_data = readings if isinstance(readings, dict) else {}
    payload = {
        "timestamp": timestamp,
        "mode": mode,
        "heater_active": bool(heater_active),
        "probes": probes_data,
        "computed": computed if computed is not None else compute_metrics(probes_data),
    }
    write_latest_atomic(terrarium, payload)
    if mode == "live":
        _record_last_read(terrarium, timestamp, probes_data)
    return payload



def compute_metrics(readings):
    """Generic, label-agnostic microclimate spread across a terrarium's probes:
    thermal gradient = warmest - coolest probe; humidity spread = most - least humid."""
    temps = [r["temp_c"] for r in readings.values() if r.get("temp_c") is not None]
    hums = [r["humidity_pct"] for r in readings.values() if r.get("humidity_pct") is not None]
    return {
        "vertical_temp_gradient_c": round(max(temps) - min(temps), 2) if len(temps) >= 2 else None,
        "humidity_spread_pct": round(max(hums) - min(hums), 1) if len(hums) >= 2 else None
    }



def detect_probes(tca):
    """Probe every multiplexer channel; return {channel: SHT31D} for channels with a live sensor."""
    probes = {}
    for ch in range(daemon.NUM_CHANNELS):
        try:
            sensor = daemon.adafruit_sht31d.SHT31D(tca[ch])
            # Touch the sensor so an empty channel raises rather than silently "detecting".
            _ = sensor.temperature
            probes[ch] = sensor
        except Exception:
            logging.debug(f"No probe on multiplexer channel {ch}")
    return probes



def detect_all_probes(i2c, tca):
    """Return {channel: SHT31D} for every channel that currently has a live, responding probe.

    Run this each cycle (not only at startup) so a probe that is unplugged or fails drops out of the
    detected set within one reading cycle — and a reconnected/hot-plugged probe is picked back up —
    without needing a daemon restart. The dashboard's settings page uses this liveness to flag an
    assigned-but-absent probe as "missing or failed". With a multiplexer every channel is probed;
    without one a single direct sensor maps to channel 0.
    """
    if tca is not None:
        return daemon.detect_probes(tca)
    try:
        sensor = daemon.adafruit_sht31d.SHT31D(i2c)
        _ = sensor.temperature  # touch it so a dead/absent direct sensor isn't falsely "detected"
        return {0: sensor}
    except Exception:
        return {}



def _record_capture_fault(database, now_iso, terrarium, label, reason, detail, lineage=None,
                          omitted_event_count=None):
    lineage = lineage or {}
    database.execute(
        "INSERT INTO sensor_capture_faults(timestamp,terrarium,label,reason,detail,resolved,"
        "producer_id,generation_id,config_revision_id,calibration_revision_id,omitted_event_count) "
        "VALUES (?,?,?,?,?,0,?,?,?,?,?)",
        (now_iso, terrarium, label, reason, str(detail), lineage.get("producer_id"),
         lineage.get("generation_id"), lineage.get("config_revision_id"),
         lineage.get("calibration_revision_id"), omitted_event_count),
    )



def _local_sample(now_iso, terrarium, label, temp_c, humidity_pct, heater_active, *,
                  fault=None):
    """Persist legacy history independently of outbox availability."""
    connection = sqlite3.connect(daemon.DB_PATH)
    try:
        connection.execute("PRAGMA journal_mode=WAL;")
        connection.execute(
            "INSERT INTO sensor_samples (timestamp,terrarium,label,temp_c,humidity_pct,heater_active) "
            "VALUES (?,?,?,?,?,?)",
            (now_iso, terrarium, label, temp_c, humidity_pct, heater_active),
        )
        if fault:
            _record_capture_fault(connection, now_iso, terrarium, label, *fault)
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()



def _record_local_gap(assignment, fields, count=1):
    """Boundedly retain an omission, extending the adjacent local-storage gap."""
    if not isinstance(count, int) or isinstance(count, bool) or count <= 0:
        raise ValueError("Local-storage gap count must be a positive integer.")
    store = daemon._outbox_store()
    database = store._connection()
    try:
        database.execute("BEGIN IMMEDIATE")
        if database.execute("SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id='bw07-pr3-1d-map-v1'").fetchone():
            raise SensorOutboxError("Mapped-era omissions require explicit fault reconciliation; canonical gap creation is blocked.")
        if database.execute("SELECT 1 FROM sensor_generation_seals WHERE producer_id=? AND generation_id=?", (assignment["producer_id"], assignment["generation_id"])).fetchone():
            raise SensorOutboxError("Sealed generation cannot accept a local gap.")
        sequence = store._next_sequence(database, assignment["producer_id"], assignment["generation_id"])
        if count > 1:
            database.execute(
                "UPDATE sensor_outbox_sequences SET last_sequence=last_sequence+? "
                "WHERE producer_id=? AND generation_id=?",
                (count - 1, assignment["producer_id"], assignment["generation_id"]),
            )
        allocated_end = sequence + count - 1
        adjacent = database.execute(
            "SELECT o.sequence,o.event_json,m.observation_count FROM sensor_outbox o "
            "JOIN sensor_outbox_gap_metadata m USING(producer_id,generation_id,sequence) "
            "WHERE o.producer_id=? AND o.generation_id=? AND o.event_type='gap_marker' "
            "AND o.delivery_state='unsent' AND json_extract(o.event_json,'$.gap_reason')='local_storage' "
            "AND json_extract(o.event_json,'$.gap_range_end')=? ORDER BY o.sequence DESC LIMIT 1",
            (assignment["producer_id"], assignment["generation_id"], sequence - 1),
        ).fetchone()
        if adjacent:
            marker = store._gap_event(
                assignment, adjacent[0], allocated_end, json.loads(adjacent[1]), "local_storage")
            encoded = json.dumps(marker, ensure_ascii=False, separators=(",", ":"))
            old_bytes = store._row_bytes(
                adjacent[1], assignment["producer_id"], assignment["generation_id"],
                "gap_marker", gap=True)
            required = max(0, store._row_bytes(
                encoded, assignment["producer_id"], assignment["generation_id"],
                "gap_marker", gap=True) - old_bytes)
        else:
            marker = store._gap_event(assignment, sequence, allocated_end, fields, "local_storage")
            encoded = json.dumps(marker, ensure_ascii=False, separators=(",", ":"))
            required = store._row_bytes(
                encoded, assignment["producer_id"], assignment["generation_id"],
                "gap_marker", gap=True)
        if (store.quota_bytes is not None and
                store._buffered_bytes(database) + required > store.quota_bytes - store.reserve_bytes):
            raise SensorOutboxHardCapError("Outbox hard cap: reserve cannot retain local-storage gap.")
        if adjacent:
            database.execute(
                "UPDATE sensor_outbox SET payload_hash=?,event_json=? "
                "WHERE producer_id=? AND generation_id=? AND sequence=?",
                (marker["payload_hash"], encoded, assignment["producer_id"],
                 assignment["generation_id"], adjacent[0]),
            )
            database.execute(
                "UPDATE sensor_outbox_gap_metadata SET last_observed_at_utc=?,observation_count=? "
                "WHERE producer_id=? AND generation_id=? AND sequence=?",
                (fields["observed_at_utc"], adjacent[2] + count, assignment["producer_id"],
                 assignment["generation_id"], adjacent[0]),
            )
        else:
            store._insert_gap(database, marker, fields["observed_at_utc"], count)
        database.commit()
        return marker, sequence, allocated_end
    except Exception:
        database.rollback()
        raise
    finally:
        database.close()



def _assert_canonical_capture_unlatched(connection=None):
    owns = connection is None
    database = connection or sqlite3.connect(daemon.DB_PATH)
    try:
        faults = database.execute(
            "SELECT id,timestamp,terrarium,label,producer_id,generation_id,"
            "config_revision_id,calibration_revision_id,omitted_event_count FROM sensor_capture_faults "
            "WHERE reason='unrepresented_local_history' AND resolved=0 ORDER BY id"
        ).fetchall()
        for (fault_id, timestamp, terrarium, label, producer_id, generation_id,
             config_revision_id, calibration_revision_id, omitted_event_count) in faults:
            recorded_lineage = (producer_id, generation_id, config_revision_id, calibration_revision_id)
            if any(value is None for value in recorded_lineage) or omitted_event_count is None:
                logging.error("Local history fault %s has no recorded lineage and remains latched.", fault_id)
                continue
            supplied = daemon.OUTBOX_ASSIGNMENT_PROVIDER(terrarium, label or "heater")
            if not supplied:
                continue
            assignment = supplied[0]
            active_lineage = tuple(assignment[key] for key in (
                "producer_id", "generation_id", "config_revision_id", "calibration_revision_id"))
            if active_lineage != recorded_lineage:
                logging.error(
                    "Local history fault %s lineage is no longer active and remains latched.", fault_id)
                continue
            try:
                observed = _outbox_timestamp(timestamp)
                marker, allocated_start, allocated_end = daemon._record_local_gap(assignment, {
                    "observed_at_utc": observed,
                    "original_timestamp": timestamp,
                    "source_timezone": "UTC",
                }, omitted_event_count)
                verification = database.execute(
                    "SELECT event_json,event_type,delivery_state FROM sensor_outbox "
                    "WHERE producer_id=? AND generation_id=? AND sequence=?",
                    (assignment["producer_id"], assignment["generation_id"], marker["sequence"]),
                ).fetchone()
                if not verification or verification[1] != "gap_marker" or verification[2] != "unsent":
                    continue
                event = json.loads(verification[0])
                if (event.get("gap_reason") != "local_storage" or
                        event.get("sequence") > allocated_start or
                        event.get("gap_range_end") != allocated_end or
                        allocated_end - allocated_start + 1 != omitted_event_count):
                    continue
                database.execute("UPDATE sensor_capture_faults SET resolved=1 WHERE id=?", (fault_id,))
                database.commit()
                logging.info(
                    "Reconciled unrepresented local history fault %s; canonical capture may resume.",
                    fault_id,
                )
            except Exception as error:
                database.rollback()
                logging.warning("Local history fault %s remains latched: %s", fault_id, error)
        latched = database.execute(
            "SELECT 1 FROM sensor_capture_faults WHERE reason='unrepresented_local_history' "
            "AND resolved=0 LIMIT 1"
        ).fetchone()
    finally:
        if owns:
            database.close()
    if latched:
        raise SensorOutboxError(
            "Canonical outbox capture is latched by unrepresented local history.")



def _capture_fault_reason(supplied, error):
    if not supplied:
        return "unprovisioned"
    if str(error) == "Assignment is not provisioned.":
        return "revision_mismatch"
    return "local_storage"



def _source_timezone():
    tz = os.getenv("TZ", "").strip()
    if tz:
        return tz
    try:
        target = os.readlink("/etc/localtime")
        marker = "/zoneinfo/"
        if marker in target:
            return target.split(marker, 1)[1]
    except OSError:
        pass
    return "UTC"



def _outbox_timestamp(stamp):
    if not isinstance(stamp, str):
        raise SensorOutboxError("Daemon observation timestamp is invalid.")
    try:
        if "T" not in stamp:
            raise ValueError
        observed = DateTime.fromisoformat(stamp.replace("Z", "+00:00"))
        return observed.replace(tzinfo=observed.tzinfo or timezone.utc).astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (TypeError, ValueError):
        raise SensorOutboxError("Daemon observation timestamp is invalid.")



def persist_terrarium_readings(now_iso, terrarium, readings, heater_active, snapshot=None, bindings=None):
    """Write one row per probe to the narrow table and refresh the latest-reading cache."""
    for label, reading in readings.items():
        try:
            supplied = (snapshot.get((terrarium, label)) if snapshot is not None
                        else daemon.OUTBOX_ASSIGNMENT_PROVIDER(terrarium, label))
            if isinstance(supplied, Exception):
                raise RuntimeError("Probe assignment unavailable at capture.") from supplied
            if not supplied:
                raise SensorOutboxError("No provisioned outbox assignment.")
            assignment, config_bytes, calibration_bytes = supplied
            original_timestamp = reading.get("original_timestamp", now_iso)
            source_timezone = reading.get("source_timezone", _source_timezone())
            event_fields = [
                {"observed_at_utc": _outbox_timestamp(now_iso), "original_timestamp": original_timestamp,
                 "source_timezone": source_timezone,
                 "raw_value": reading.get("raw_temp_c", reading.get("temp_c")), "raw_unit": "C",
                 "calibrated_value": reading.get("temp_c"), "calibrated_unit": "C"},
                {"observed_at_utc": _outbox_timestamp(now_iso), "original_timestamp": original_timestamp,
                 "source_timezone": source_timezone,
                 "raw_value": reading.get("raw_humidity_pct", reading.get("humidity_pct")), "raw_unit": "%",
                 "calibrated_value": reading.get("humidity_pct"), "calibrated_unit": "%"},
            ]
            if not daemon._mapping_active():
                conn = sqlite3.connect(daemon.DB_PATH)
                try:
                    conn.execute("PRAGMA journal_mode=WAL;")
                    daemon._outbox_store().capture_readings(assignment, config_bytes, calibration_bytes, event_fields, connection=conn)
                    conn.execute("INSERT INTO sensor_samples(timestamp,terrarium,label,temp_c,humidity_pct,heater_active) VALUES (?,?,?,?,?,?)", (now_iso, terrarium, label, reading.get("temp_c"), reading.get("humidity_pct"), heater_active))
                    conn.commit()
                except Exception:
                    conn.rollback()
                    raise
                finally:
                    conn.close()
                continue
            precheck = sqlite3.connect(daemon.DB_PATH)
            try:
                _assert_canonical_capture_unlatched(precheck)
            finally:
                precheck.close()
            assignment, prepared, required = daemon._outbox_store().prepare_mapped(assignment, config_bytes, calibration_bytes, event_fields)
            conn = sqlite3.connect(daemon.DB_PATH)
            try:
                conn.execute("PRAGMA journal_mode=WAL;")
                inserted = conn.execute("""
                    INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active)
                    VALUES (?, ?, ?, ?, ?, ?)
                """, (now_iso, terrarium, label, reading.get("temp_c"), reading.get("humidity_pct"), heater_active))
                daemon._outbox_store().capture_prepared_mapped(conn, inserted.lastrowid, assignment, prepared, ["temperature", "humidity"], required)
                if bindings:
                    record_capture(conn, inserted.lastrowid, bindings.get(label))
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        except SensorOutboxHardCapError as e:
            logging.critical(f"Instrumentation hard cap while persisting {terrarium} probe {label!r}: {e}")
            try:
                failed_gap_count = 0
                if supplied:
                    for fields in event_fields:
                        try:
                            daemon._record_local_gap(supplied[0], fields)
                        except Exception as gap_error:
                            failed_gap_count += 1
                            logging.critical(
                                f"Unable to represent local history gap for {terrarium} probe {label!r}: {gap_error}")
                daemon._local_sample(now_iso, terrarium, label, reading.get("temp_c"),
                              reading.get("humidity_pct"), heater_active,
                              fault=("unrepresented_local_history" if failed_gap_count else "local_storage",
                                     e, supplied[0] if failed_gap_count and supplied else None,
                                     failed_gap_count or 2))
            except Exception as local_error:
                logging.critical(f"Unable to retain local history for {terrarium} probe {label!r}: {local_error}")
        except SensorOutboxError as e:
            logging.error(f"Outbox capture blocked; local history retained for {terrarium} probe {label!r}: {e}")
            try:
                daemon._local_sample(now_iso, terrarium, label, reading.get("temp_c"),
                              reading.get("humidity_pct"), heater_active,
                              fault=(_capture_fault_reason(supplied, e), e))
            except Exception as local_error:
                logging.critical(f"Unable to retain local history for {terrarium} probe {label!r}: {local_error}")
        except Exception as e:
            logging.error(f"Failed to persist {terrarium} probe {label!r}: {e}")
            try:
                daemon._local_sample(now_iso, terrarium, label, reading.get("temp_c"),
                              reading.get("humidity_pct"), heater_active,
                              fault=("local_storage", e))
            except Exception as local_error:
                logging.critical(f"Unable to retain local history for {terrarium} probe {label!r}: {local_error}")

    write_latest_live_atomic(
        terrarium,
        readings,
        timestamp=now_iso,
        heater_active=heater_active,
        mode="live",
    )
