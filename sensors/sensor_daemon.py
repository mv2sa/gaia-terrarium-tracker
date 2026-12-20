#!/usr/bin/env python3
"""Terrarium sensor daemon (V5 — dynamic mapping).

Probes are SHT31-D temp/humidity sensors on a TCA9548A I2C multiplexer (channels 0-7).
Which channel belongs to which terrarium — and what each probe is labelled — is driven
entirely by config/sensor_map.json instead of being hard-coded. This lets the dashboard
assign arbitrary terrariums and probe labels without code changes.

Readings are stored in a single narrow table (sensor_samples) keyed by terrarium + label,
so any number of terrariums/probes is supported.
"""
import os
import sys
import time
import json
import binascii
import sqlite3
import logging
import signal
import threading
from datetime import datetime

import board
import busio
import adafruit_sht31d
import adafruit_tca9548a

SQLITE_OPERATIONAL_ERROR = sqlite3.OperationalError
SQLITE_DATABASE_ERROR = sqlite3.DatabaseError


def _is_retryable_sqlite(error):
    """Only SQLite busy/locked errors are transient (including extended codes)."""
    if not isinstance(error, sqlite3.DatabaseError):
        return False
    code = getattr(error, "sqlite_errorcode", None)
    return code is not None and (code & 0xff) in (
        sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED,
    )

try:
    from sensor_config_authority import (SensorConfigAuthorityError, SensorConfigTransientError,
                                         load_effective_config, resolve_config_source)
except ImportError:
    from sensors.sensor_config_authority import (SensorConfigAuthorityError, SensorConfigTransientError,
                                                 load_effective_config, resolve_config_source)

try:
    CONFIG_SOURCE = resolve_config_source()
except SensorConfigAuthorityError as error:
    if __name__ == "__main__":
        raise SystemExit(78) from error
    raise

try:
    from sensor_config import NUM_CHANNELS, is_valid_terrarium_id
except ImportError:  # imported as part of the 'sensors' package (e.g. in the test suite)
    from sensors.sensor_config import NUM_CHANNELS, is_valid_terrarium_id

try:
    from sensor_outbox import SensorOutboxError, SensorOutboxHardCapError, SensorOutboxStore
except ImportError:
    from sensors.sensor_outbox import SensorOutboxError, SensorOutboxHardCapError, SensorOutboxStore
try:
    from sensor_provisioning import SensorProvisioningClient, ProvisioningError, decode_credential_secret
except ImportError:
    from sensors.sensor_provisioning import SensorProvisioningClient, ProvisioningError, decode_credential_secret
try:
    from sensor_outbox_sender import HostileAckError, SensorOutboxSender
except ImportError:
    from sensors.sensor_outbox_sender import HostileAckError, SensorOutboxSender
try:
    from sensor_mapping import active_assignment as mapped_active_assignment
except ImportError:
    from sensors.sensor_mapping import active_assignment as mapped_active_assignment
try:
    from sensor_transition_store import TransitionStore
    from sensor_transition_worker import ConfigTransitionWorker
    from sensor_sender_scheduler import SensorSenderScheduler
except ImportError:
    from sensors.sensor_transition_store import TransitionStore
    from sensors.sensor_transition_worker import ConfigTransitionWorker
    from sensors.sensor_sender_scheduler import SensorSenderScheduler

if __package__:
    from .sensor_install_paths import configured_data_root
else:
    from sensor_install_paths import configured_data_root

BASE_DIR = configured_data_root()
os.makedirs(os.path.join(BASE_DIR, "data"), exist_ok=True)
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s',
    handlers=[
        logging.FileHandler(os.path.join(BASE_DIR, "data/daemon.log")),
        logging.StreamHandler(sys.stdout)
    ]
)

DB_PATH = os.path.join(BASE_DIR, "data/sensor_log.db")
LATEST_PATH_TEMPLATE = os.path.join(BASE_DIR, "data/latest_reading_{}.json")
CALIBRATION_PATH = os.path.join(BASE_DIR, "config/calibration.json")
SENSOR_MAP_PATH = os.path.join(BASE_DIR, "config/sensor_map.json")
DETECTED_CHANNELS_PATH = os.path.join(BASE_DIR, "data/detected_channels.json")
PROVISIONING_STATE_PATH = os.getenv("SENSOR_PROVISIONING_STATE_PATH", os.path.join(BASE_DIR, "data/provisioning"))
OUTBOX_RESERVE_BYTES = 707840
DEFAULT_OUTBOX_QUOTA_BYTES = 64 * 1024 * 1024
PERMANENT_CONFIG_EXIT_STATUS = 78
TRANSIENT_CONFIG_EXIT_STATUS = 75


def _outbox_quota_bytes():
    value = os.getenv("SENSOR_OUTBOX_QUOTA_BYTES", str(DEFAULT_OUTBOX_QUOTA_BYTES))
    try:
        quota = int(value)
    except (TypeError, ValueError) as error:
        raise ValueError("SENSOR_OUTBOX_QUOTA_BYTES must be a positive integer") from error
    if quota <= OUTBOX_RESERVE_BYTES:
        raise ValueError("SENSOR_OUTBOX_QUOTA_BYTES must exceed the outbox reserve")
    return quota


OUTBOX_QUOTA_BYTES = _outbox_quota_bytes()

READ_INTERVAL_SECONDS = 900
LIVE_READ_INTERVAL_SECONDS = int(os.getenv("LIVE_READ_INTERVAL_SECONDS", "60"))
LAST_READ_TIMESTAMPS = {}
LAST_READINGS = {}
# Labels used only when auto-seeding a brand-new sensor map from local deployment config.
DEFAULT_SEED_LABELS = {0: "Upper Perch", 1: "Shaded Canopy", 2: "Mid Tier", 3: "Forest Floor"}
DEFAULT_SEED_TERRARIUM = os.getenv("DEFAULT_SENSOR_TERRARIUM", "").strip().lower()

running = True
OUTBOX_STORE = None
OUTBOX_PROVISIONING_CLIENT = None
OUTBOX_SENDER_INTERVAL_SECONDS = 5
OUTBOX_SENDER_ENABLED = os.getenv("SENSOR_OUTBOX_SENDER_ENABLED", "1") == "1"
CONFIG_SYNC_INTERVAL_SECONDS = 5

_this_module = sys.modules.get(__name__)
if _this_module is not None:
    sys.modules.setdefault("sensor_daemon", _this_module)
    sys.modules.setdefault("sensors.sensor_daemon", _this_module)

try:
    from sensor_buzz_status import capture_bindings
    from sensor_daemon_support import (
        _assert_canonical_capture_unlatched,
        _capture_fault_reason,
        _local_sample,
        _outbox_timestamp,
        _read_json,
        _record_local_gap,
        _source_timezone,
        _write_json_atomic,
        compute_metrics,
        cycle_snapshot,
        detect_all_probes,
        detect_probes,
        get_probe_offsets,
        init_mapping_boundary,
        init_schema_tables,
        load_sensor_map,
        pi_capture_snapshot,
        persist_terrarium_readings,
        seed_sensor_map_if_missing,
        write_latest_atomic,
        write_latest_live_atomic,
    )
except ImportError:
    from sensors.sensor_buzz_status import capture_bindings
    from sensors.sensor_daemon_support import (
        _assert_canonical_capture_unlatched,
        _capture_fault_reason,
        _local_sample,
        _outbox_timestamp,
        _read_json,
        _record_local_gap,
        _source_timezone,
        _write_json_atomic,
        compute_metrics,
        cycle_snapshot,
        detect_all_probes,
        detect_probes,
        get_probe_offsets,
        init_mapping_boundary,
        init_schema_tables,
        load_sensor_map,
        pi_capture_snapshot,
        persist_terrarium_readings,
        seed_sensor_map_if_missing,
        write_latest_atomic,
        write_latest_live_atomic,
    )




def _config_sync_enabled():
    return os.getenv("SENSOR_CONFIG_SYNC_ENABLED", "") == "1"


def run_config_sync(*, sleep=None, worker_factory=ConfigTransitionWorker,
                    connection_factory=sqlite3.connect):
    """Reconcile and, only when explicitly enabled, publish configuration transitions."""
    pause = sleep or time.sleep
    started = False
    while running:
        connection = None
        try:
            client = _provisioning_client()
            if client is None:
                # Credential/client creation is recoverable (for example while a
                # secret is being provisioned); do not permanently kill the
                # default-off reconciliation worker.
                logging.error("Sensor config sync provisioning client unavailable; retrying")
                pause(CONFIG_SYNC_INTERVAL_SECONDS)
                continue
            connection = connection_factory(DB_PATH)
            store = TransitionStore(connection)
            worker = worker_factory(store, client, sync_enabled=_config_sync_enabled())
            started = True
            worker.run_once()
        except Exception as error:
            if _is_retryable_sqlite(error):
                logging.error("Sensor config sync database temporarily unavailable; retrying: %s", error)
                started = True
                pause(CONFIG_SYNC_INTERVAL_SECONDS)
                continue
            if isinstance(error, sqlite3.DatabaseError):
                logging.critical("Sensor config sync database is corrupt or incompatible: %s", error)
                return
            if not started:
                logging.critical("Sensor config sync startup failed; acquisition remains available: %s", error)
                return
            logging.error("Sensor config sync cycle failed; retrying: %s", error)
        finally:
            if connection is not None:
                connection.close()
        pause(CONFIG_SYNC_INTERVAL_SECONDS)


def start_config_sync(*, thread_factory=threading.Thread):
    worker = thread_factory(target=run_config_sync, name="sensor-config-sync", daemon=True)
    worker.start()
    return worker


def _provisioning_client():
    global OUTBOX_PROVISIONING_CLIENT
    if OUTBOX_PROVISIONING_CLIENT is None:
        try:
            secret_bytes = decode_credential_secret(os.getenv("SENSOR_CREDENTIAL_SECRET", ""))
            credential_id = os.getenv("SENSOR_CREDENTIAL_ID", "credential")
            keyring = {credential_id: secret_bytes}
            active_id = os.getenv("SENSOR_ACTIVE_SIGNER_ID", "").strip()
            active_secret = os.getenv("SENSOR_ACTIVE_SIGNER_SECRET", "")
            if bool(active_id) != bool(active_secret):
                raise ProvisioningError("Active signer configuration is incomplete.")
            if active_id:
                active_bytes = decode_credential_secret(active_secret)
                if active_id == credential_id and active_bytes != secret_bytes:
                    raise ProvisioningError("Active signer conflicts with transport credential.")
                keyring[active_id] = active_bytes
            else:
                active_id, active_bytes = credential_id, secret_bytes
            OUTBOX_PROVISIONING_CLIENT = SensorProvisioningClient(
                os.getenv("SENSOR_SERVER_URL", "http://127.0.0.1"),
                credential_id,
                os.getenv("SENSOR_NODE_ID", "node"),
                secret_bytes,
                PROVISIONING_STATE_PATH,
                active_signer_id=active_id,
                active_signer_secret=active_bytes,
                keyring=keyring,
            )
        except (ValueError, binascii.Error, ProvisioningError):
            return None
    return OUTBOX_PROVISIONING_CLIENT


def _provisioned_assignment(terrarium, label):
    """Resolve the acknowledged assignment and retained exact revision bytes."""
    database = None
    try:
        database = sqlite3.connect(DB_PATH)
        if not database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_local_schema_migrations'").fetchone():
            client = _provisioning_client()
            return client.provisioned_assignment(terrarium, label) if client else None
        mapped = mapped_active_assignment(database, terrarium, label)
        boundary = database.execute("SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id='bw07-pr3-1d-map-v1'").fetchone()
        if mapped:
            return mapped
        if boundary:
            return None
    except sqlite3.Error:
        raise
    finally:
        if database is not None:
            database.close()
    client = _provisioning_client()
    return client.provisioned_assignment(terrarium, label) if client else None


OUTBOX_ASSIGNMENT_PROVIDER = _provisioned_assignment


def _mapping_active():
    database = None
    try:
        database = sqlite3.connect(DB_PATH)
        if not database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_local_schema_migrations'").fetchone():
            return False
        marked = database.execute("SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id='bw07-pr3-1d-map-v1'").fetchone()
        return bool(marked)
    except sqlite3.Error:
        raise
    finally:
        if database is not None:
            database.close()


def _mapped_provisioned(assignment, config, calibration):
    try:
        database = sqlite3.connect(DB_PATH)
        resolved = mapped_active_assignment(database, assignment["terrarium_id"], assignment["label"])
        database.close()
        return bool(resolved and resolved[0] == assignment and resolved[1] == config and resolved[2] == calibration)
    except (sqlite3.Error, KeyError):
        return False


def _outbox_store():
    global OUTBOX_STORE
    if OUTBOX_STORE is None:
        OUTBOX_STORE = SensorOutboxStore(DB_PATH, _mapped_provisioned,
                                         quota_bytes=OUTBOX_QUOTA_BYTES,
                                         reserve_bytes=OUTBOX_RESERVE_BYTES)
        OUTBOX_STORE.initialize()
    return OUTBOX_STORE


def run_outbox_sender(*, sleep=None, sender_factory=SensorOutboxSender,
                      scheduler_factory=SensorSenderScheduler):
    """Run delivery independently; acquisition never calls this worker or its transport."""
    if not OUTBOX_SENDER_ENABLED:
        logging.info("Sensor outbox sender disabled; acquisition and capture remain enabled.")
        return
    pause = sleep or time.sleep
    while running:
        client = _provisioning_client()
        if client:
            database = None
            assignments = None
            try:
                database = sqlite3.connect(DB_PATH)
                mapped_mode = _mapping_active()
                if mapped_mode:
                    scopes = database.execute("SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label").fetchall()
                    assignments = [mapped_active_assignment(database, *scope) for scope in scopes]
                else:
                    assignments = client.provisioned_assignments()
            except SQLITE_DATABASE_ERROR as error:
                if _is_retryable_sqlite(error):
                    logging.error("Outbox sender database temporarily unavailable; retrying: %s", error)
                else:
                    logging.critical("Outbox sender database is corrupt or incompatible: %s", error)
                    return
            except SensorOutboxError as error:
                logging.critical("Outbox sender blocked: %s", error)
                return
            finally:
                if database is not None:
                    database.close()
            if assignments is None:
                pause(OUTBOX_SENDER_INTERVAL_SECONDS)
                continue
            try:
                sealed_db = sqlite3.connect(DB_PATH)
            except SQLITE_DATABASE_ERROR as error:
                if _is_retryable_sqlite(error):
                    logging.error("Outbox sender transition database temporarily unavailable; retrying: %s", error)
                    pause(OUTBOX_SENDER_INTERVAL_SECONDS)
                    continue
                logging.critical("Outbox sender transition database is corrupt or incompatible: %s", error)
                return
            try:
                transition_store = TransitionStore(sealed_db)
                try:
                    sealed = transition_store.sealed_assignment_envelopes()
                except ValueError as error:
                    logging.error("Sealed sender evidence is invalid; retaining evidence and continuing active delivery: %s", error)
                    sealed = []
                sealed_pairs = [(f"sealed:{x['producer_id']}:{x['generation_id']}", sender_factory(
                    _outbox_store(), client.base_url, client.credential_id, client.node_id,
                    client.secret, x, active_signer_id=client.active_signer_id,
                    active_signer_secret=client.active_signer_secret)) for x in sealed]
                active_pairs = [(f"active:{x[0]['producer_id']}:{x[0]['generation_id']}", sender_factory(
                    _outbox_store(), client.base_url, client.credential_id, client.node_id,
                    client.secret, x[0], active_signer_id=client.active_signer_id,
                    active_signer_secret=client.active_signer_secret)) for x in assignments]
                results = scheduler_factory(_outbox_store()).run_cycle(sealed_pairs, active_pairs)
                for _scope, _ok, error in results:
                    if isinstance(error, HostileAckError):
                        raise error
                    if error:
                        logging.error("Outbox sender attempt failed; rows retained: %s", error)
            except HostileAckError:
                logging.critical("ACTION REQUIRED: hostile sensor ACK signature detected; outbox delivery halted for every assignment.")
                return
            except SQLITE_DATABASE_ERROR as error:
                if _is_retryable_sqlite(error):
                    logging.error("Outbox sender cycle database temporarily unavailable; retrying: %s", error)
                else:
                    logging.critical("Outbox sender cycle database is corrupt or incompatible: %s", error)
                    return
            except Exception as error:
                logging.error("Outbox sender cycle failed; rows retained: %s", error)
            finally:
                sealed_db.close()
        pause(OUTBOX_SENDER_INTERVAL_SECONDS)


def start_outbox_sender(*, thread_factory=threading.Thread):
    """Start the default bounded delivery worker as a daemon thread."""
    worker = thread_factory(target=run_outbox_sender, name="sensor-outbox-sender", daemon=True)
    worker.start()
    return worker


def _outbox_capture(terrarium, label, fields, connection, supplied=None):
    _assert_canonical_capture_unlatched(connection)
    supplied = supplied if supplied is not None else OUTBOX_ASSIGNMENT_PROVIDER(terrarium, label)
    if not supplied:
        raise SensorOutboxError("No provisioned outbox assignment.")
    assignment, config_bytes, calibration_bytes = supplied
    store = _outbox_store()
    fields["observed_at_utc"] = _outbox_timestamp(fields["observed_at_utc"])
    event_type = fields.pop("event_type")
    if event_type == "reading":
        return store.capture_reading(assignment, config_bytes, calibration_bytes, connection=connection, **fields)
    return store.capture_heater_marker(assignment, config_bytes, calibration_bytes, connection=connection, **fields)



def signal_handler(signum, frame):
    global running
    logging.info(f"Signal {signum} received. Shutting down gracefully...")
    running = False


signal.signal(signal.SIGTERM, signal_handler)
signal.signal(signal.SIGINT, signal_handler)


def interruptible_sleep(seconds):
    start_time = time.time()
    while running and (time.time() - start_time) < seconds:
        time.sleep(1)


def init_db():
    """Create the narrow, terrarium-agnostic readings table (one row per probe per cycle)."""
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    init_schema_tables(conn)
    global OUTBOX_STORE
    OUTBOX_STORE = SensorOutboxStore(DB_PATH, _mapped_provisioned,
                                     quota_bytes=OUTBOX_QUOTA_BYTES,
                                     reserve_bytes=OUTBOX_RESERVE_BYTES)
    OUTBOX_STORE.initialize(conn)
    conn.commit()
    if CONFIG_SOURCE == "server":
        conn.close()
        return
    init_mapping_boundary(conn, _provisioning_client(), SENSOR_MAP_PATH)
    conn.close()






def load_calibration():
    """Calibration is keyed by terrarium -> probes -> label -> {temp_offset_c, humidity_offset_pct}."""
    if not os.path.exists(CALIBRATION_PATH):
        try:
            os.makedirs(os.path.dirname(CALIBRATION_PATH), exist_ok=True)
            with open(CALIBRATION_PATH, 'w') as f:
                json.dump({}, f, indent=2)
            logging.info(f"Created default calibration file at {CALIBRATION_PATH}")
        except Exception as e:
            logging.error(f"Failed to create default calibration file: {e}")
        return {}
    return _read_json(CALIBRATION_PATH, {})


_SERVER_CONFIG = None


def load_runtime_config():
    global _SERVER_CONFIG
    try:
        _SERVER_CONFIG = load_effective_config(DB_PATH)
    except SensorConfigTransientError:
        if _SERVER_CONFIG is None:
            raise
        logging.warning("Sensor authority database temporarily unavailable; retaining last valid configuration.")
    except SensorConfigAuthorityError:
        _SERVER_CONFIG = None
        raise
    return _SERVER_CONFIG













def _last_read_timestamp_for(terrarium, last_read_timestamps=None):
    if last_read_timestamps and terrarium in last_read_timestamps:
        return last_read_timestamps[terrarium]
    if terrarium in LAST_READ_TIMESTAMPS:
        return LAST_READ_TIMESTAMPS[terrarium]
    try:
        path = LATEST_PATH_TEMPLATE.format(terrarium)
        if os.path.exists(path):
            with open(path, "r") as f:
                data = json.load(f)
                if isinstance(data, dict) and data.get("timestamp"):
                    return data["timestamp"]
    except Exception:
        pass
    return None


def _last_read_probes_for(terrarium, last_readings=None):
    if last_readings and terrarium in last_readings:
        return last_readings[terrarium]
    if terrarium in LAST_READINGS:
        return LAST_READINGS[terrarium]
    try:
        path = LATEST_PATH_TEMPLATE.format(terrarium)
        if os.path.exists(path):
            with open(path, "r") as f:
                data = json.load(f)
                if isinstance(data, dict) and isinstance(data.get("probes"), dict):
                    return data["probes"]
    except Exception:
        pass
    return {}


def record_heater_markers(now_iso, terrariums, last_read_timestamps=None, last_readings=None):
    """Persist an explicit heater-active marker per terrarium. Probe values are NULL because
    SHT31 readings are unreliable while the on-chip heater is energized; the marker keeps
    heater_active=1 truthful in history and the latest cache."""
    if CONFIG_SOURCE == "server":
        for terrarium in terrariums:
            _local_sample(now_iso, terrarium, "", None, None, 1)
        for terrarium in terrariums:
            marker_ts = _last_read_timestamp_for(terrarium, last_read_timestamps) or now_iso
            marker_probes = _last_read_probes_for(terrarium, last_readings)
            marker = {"timestamp": marker_ts, "mode": "cycling", "heater_active": True, "probes": marker_probes,
                      "computed": compute_metrics(marker_probes)}
            write_latest_atomic(terrarium, marker)
        return
    for terrarium in terrariums:
        conn = None
        try:
            event = {
                "event_type": "heater_marker", "observed_at_utc": now_iso,
                "original_timestamp": now_iso, "source_timezone": _source_timezone(),
                "heater_state": "on", "heater_reason": "scheduled_dry_down",
            }
            supplied = OUTBOX_ASSIGNMENT_PROVIDER(terrarium, "heater")
            if not supplied:
                raise SensorOutboxError("No provisioned outbox assignment.")
            assignment, config_bytes, calibration_bytes = supplied
            if not _mapping_active():
                conn = sqlite3.connect(DB_PATH)
                conn.execute("PRAGMA journal_mode=WAL;")
                _outbox_capture(terrarium, "heater", event, conn, (assignment, config_bytes, calibration_bytes))
                conn.execute("INSERT INTO sensor_samples(timestamp,terrarium,label,temp_c,humidity_pct,heater_active) VALUES (?,?,'',NULL,NULL,1)", (now_iso, terrarium))
                conn.commit()
                continue
            precheck = sqlite3.connect(DB_PATH)
            try:
                _assert_canonical_capture_unlatched(precheck)
            finally:
                precheck.close()
            assignment, prepared, required = _outbox_store().prepare_mapped(assignment, config_bytes, calibration_bytes, [event])
            conn = sqlite3.connect(DB_PATH)
            conn.execute("PRAGMA journal_mode=WAL;")
            cursor = conn.cursor()
            inserted = cursor.execute("""INSERT INTO sensor_samples
                (timestamp, terrarium, label, temp_c, humidity_pct, heater_active)
                VALUES (?, ?, '', NULL, NULL, 1)""", (now_iso, terrarium))
            _outbox_store().capture_prepared_mapped(conn, inserted.lastrowid, assignment, prepared, ["heater-marker"], required)
            conn.commit()
        except SensorOutboxHardCapError as e:
            if conn is not None:
                conn.rollback()
            logging.critical(f"Instrumentation hard cap while recording heater marker: {e}")
            try:
                supplied = OUTBOX_ASSIGNMENT_PROVIDER(terrarium, "heater")
                gap_failed = False
                if supplied:
                    try:
                        _record_local_gap(supplied[0], event)
                    except Exception as gap_error:
                        gap_failed = True
                        logging.critical(
                            f"Unable to represent heater local history gap for {terrarium}: {gap_error}")
                _local_sample(now_iso, terrarium, "", None, None, 1,
                              fault=("unrepresented_local_history" if gap_failed else "local_storage",
                                      e, supplied[0] if gap_failed and supplied else None, 1))
            except Exception as local_error:
                logging.critical(f"Unable to retain heater local history: {local_error}")
        except SensorOutboxError as e:
            if conn is not None:
                conn.rollback()
            logging.error(f"Outbox capture blocked; local history retained for heater marker: {e}")
            try:
                supplied = OUTBOX_ASSIGNMENT_PROVIDER(terrarium, "heater")
                if supplied and "provision" not in str(e).lower():
                    try:
                        _record_local_gap(supplied[0], event)
                    except Exception as gap_error:
                        logging.critical(
                            f"Unable to represent heater local history gap for {terrarium}: {gap_error}")
                _local_sample(now_iso, terrarium, "", None, None, 1,
                              fault=(_capture_fault_reason(supplied, e), e))
            except Exception as local_error:
                logging.critical(f"Unable to retain heater local history: {local_error}")
        except Exception as e:
            if conn is not None:
                conn.rollback()
            logging.error(f"Failed to record heater marker: {e}")
            try:
                _local_sample(now_iso, terrarium, "", None, None, 1, fault=("local_storage", e))
            except Exception as local_error:
                logging.critical(f"Unable to retain heater local history: {local_error}")
        finally:
            if conn is not None:
                conn.close()

    for terrarium in terrariums:
        marker_ts = _last_read_timestamp_for(terrarium, last_read_timestamps) or now_iso
        marker_probes = _last_read_probes_for(terrarium, last_readings)
        marker = {"timestamp": marker_ts, "mode": "cycling", "heater_active": True, "probes": marker_probes,
                  "computed": compute_metrics(marker_probes)}
        write_latest_atomic(terrarium, marker)



def main():
    logging.info("Starting Terrarium Sensor Daemon V5 (dynamic mapping)...")
    init_db()
    if CONFIG_SOURCE == "server":
        try:
            load_runtime_config()
        except SensorConfigTransientError as error:
            logging.critical("Server sensor configuration temporarily unavailable; refusing capture: %s", error)
            sys.exit(TRANSIENT_CONFIG_EXIT_STATUS)
        except SensorConfigAuthorityError as error:
            logging.critical("Server sensor configuration unavailable; refusing capture: %s", error)
            sys.exit(PERMANENT_CONFIG_EXIT_STATUS)

    # Background recovery workers exist before acquisition begins.
    start_config_sync()
    start_outbox_sender()

    try:
        i2c = busio.I2C(board.SCL, board.SDA)
    except Exception as e:
        logging.critical(f"Failed to initialize I2C bus: {e}")
        sys.exit(1)

    tca = None
    try:
        if 0x70 in i2c.scan():
            tca = adafruit_tca9548a.TCA9548A(i2c)
            logging.info("TCA9548A Multiplexer detected at 0x70. Running in multiplexer mode.")
        else:
            logging.info("TCA9548A Multiplexer (0x70) not found. Running in single direct sensor mode.")
    except Exception as e:
        logging.info(f"Failed to scan I2C bus: {e}. Falling back to single direct sensor mode.")
        tca = None

    if tca is not None:
        probes_by_channel = detect_probes(tca)
    else:
        # Single sensor wired directly to the bus (no multiplexer) maps to channel 0.
        probes_by_channel = detect_all_probes(i2c, tca)
        if probes_by_channel:
            logging.info("Direct SHT31 sensor detected at 0x44. Mapped to channel 0.")

    if not probes_by_channel:
        logging.critical("No sensors initialized. Exiting.")
        sys.exit(1)

    detected_channels = sorted(probes_by_channel.keys())
    _write_json_atomic(DETECTED_CHANNELS_PATH, detected_channels)
    if CONFIG_SOURCE == "pi":
        seed_sensor_map_if_missing(detected_channels)
    logging.info(f"Detected probes on channels: {detected_channels}")
    cycle_count = 0
    last_read_timestamps = {}
    last_readings = {}
    while running:
        persist_cycles = max(1, READ_INTERVAL_SECONDS // LIVE_READ_INTERVAL_SECONDS)
        try:
            should_persist = (cycle_count % persist_cycles == 0)
            now = datetime.now().astimezone()
            now_iso = now.isoformat()
            source_timezone = _source_timezone()

            # Refresh which channels currently have a live probe so a removed/failed sensor drops
            # out (and a reconnected/hot-plugged one is picked back up) without a daemon restart.
            # The settings page reads this liveness to flag assigned-but-absent probes as missing.
            if should_persist:
                probes_by_channel = detect_all_probes(i2c, tca)
                _write_json_atomic(DETECTED_CHANNELS_PATH, sorted(probes_by_channel.keys()))

            if CONFIG_SOURCE == "server":
                try:
                    load_runtime_config()
                except SensorConfigAuthorityError as error:
                    logging.critical("Server sensor configuration invalid; refusing capture: %s", error)
                    raise SystemExit(PERMANENT_CONFIG_EXIT_STATUS) from error
            sensor_map = load_sensor_map()
            # Group assigned + physically-present channels by terrarium.
            terrarium_channels = {}
            for entry in sensor_map:
                ch = entry["channel"]
                if ch in probes_by_channel:
                    terrarium_channels.setdefault(entry["terrarium"], []).append(entry)
            active_terrariums = list(terrarium_channels.keys())

            # Midday Heater Cycle (12:30 PM - 12:45 PM)
            if now.hour == 12 and 30 <= now.minute < 45:
                # Record dry-down markers before energizing heaters so blocking SQLite/file I/O
                # stays outside the energized heater shutdown window.
                if active_terrariums:
                    record_heater_markers(
                        now_iso,
                        active_terrariums,
                        last_read_timestamps=last_read_timestamps,
                        last_readings=last_readings,
                    )
                if not running:
                    break
                logging.info("Midday dry-down: Activating SHT31 heaters.")
                activated_probes = []
                try:
                    for ch, probe in probes_by_channel.items():
                        if not running:
                            break
                        activated_probes.append((ch, probe))
                        try:
                            probe.heater = True
                        except Exception as e:
                            logging.error(f"Failed to turn on heater for channel {ch}: {e}")
                    if running:
                        interruptible_sleep(720)  # Keep heaters active for 12 minutes
                finally:
                    if activated_probes:
                        logging.info("Deactivating SHT31 heaters.")
                        for ch, probe in activated_probes:
                            try:
                                probe.heater = False
                            except Exception as e:
                                logging.error(f"Failed to turn off heater for channel {ch}: {e}")
                if not running:
                    break
                interruptible_sleep(180)  # Settle before taking readings
                if not running:
                    break
                cycle_count = 0
                continue

            if CONFIG_SOURCE == "server":
                cal = {terrarium: {"probes": {label: {"temp_offset_c": offsets[0], "humidity_offset_pct": offsets[1]}
                                      for label, offsets in ((p["label"], _SERVER_CONFIG.calibration_for(terrarium, p["label"]))
                                                             for p in entries)}} for terrarium, entries in terrarium_channels.items()}
                cycle_assignments = cycle_snapshot(_SERVER_CONFIG) if should_persist else None
            else:
                cal = load_calibration()
                cycle_assignments = pi_capture_snapshot(terrarium_channels) if should_persist else None

            for terrarium, entries in terrarium_channels.items():
                bindings = capture_bindings(entries, cycle_assignments, CONFIG_SOURCE) if should_persist else None
                readings = {}
                for entry in entries:
                    ch = entry["channel"]
                    label = entry["label"]
                    probe = probes_by_channel[ch]
                    try:
                        temp_off, hum_off = get_probe_offsets(cal, terrarium, label)
                        raw_temp = probe.temperature
                        raw_hum = probe.relative_humidity
                        temp = raw_temp + temp_off
                        hum = max(0.0, min(100.0, raw_hum + hum_off))
                        readings[label] = {"raw_temp_c": round(raw_temp, 2), "temp_c": round(temp, 2),
                                            "raw_humidity_pct": round(raw_hum, 1), "humidity_pct": round(hum, 1),
                                            "original_timestamp": now_iso, "source_timezone": source_timezone}
                    except Exception as e:
                        logging.error(f"Failed to read {terrarium} probe '{label}' (channel {ch}): {e}")
                        readings[label] = {"temp_c": None, "humidity_pct": None}
                    if entry.get('_review'):
                        readings[label]['_review'] = entry['_review']
                if readings:
                    last_read_timestamps[terrarium] = now_iso
                    LAST_READ_TIMESTAMPS[terrarium] = now_iso
                    last_readings[terrarium] = readings
                    LAST_READINGS[terrarium] = readings
                    if should_persist:
                        persist_terrarium_readings(now_iso, terrarium, readings, 0, cycle_assignments, bindings)
                    else:
                        write_latest_live_atomic(terrarium, readings, now_iso)

            if active_terrariums:
                logging.info(f"Heartbeat logged for: {', '.join(active_terrariums)}")
            else:
                logging.info("Heartbeat: no probes assigned to a terrarium yet (configure via dashboard).")
        except Exception as e:
            logging.error(f"Error in sensor daemon main loop: {e}")
        cycle_count = (cycle_count + 1) % persist_cycles
        interruptible_sleep(LIVE_READ_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()


__all__ = [
    "adafruit_sht31d",
    "is_valid_terrarium_id",
    "NUM_CHANNELS",
    "compute_metrics",
    "detect_probes",
    "detect_all_probes",
    "write_latest_live_atomic",
    "LIVE_READ_INTERVAL_SECONDS",
    "READ_INTERVAL_SECONDS",
    "LAST_READ_TIMESTAMPS",
    "LAST_READINGS",
]
