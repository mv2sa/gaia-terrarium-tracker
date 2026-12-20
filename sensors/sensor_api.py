#!/usr/bin/env python3
"""Terrarium Pi Sensor API (V5 — dynamic mapping).

Serves per-terrarium readings keyed by the terrarium id directly (no hard-coded terrarium ids)
and exposes the sensor map so the dashboard can assign probes to terrariums and label them.
"""
import os
import json
import re
import time
import sqlite3
from contextlib import asynccontextmanager
from urllib.parse import quote as _uri_quote
from fastapi import FastAPI, Query, HTTPException, Body
from fastapi.middleware.cors import CORSMiddleware
from datetime import datetime

_TRANSITION_STATES = ("fetched", "staged", "acknowledged", "switched", "committed", "blocked")
_TRANSITION_OPS_TABLE = "sensor_config_transition_operations"

# Stable error codes returned when the DB is unavailable or incompatible.
_CODE_DB_UNAVAILABLE = "OPERATIONAL_STATUS_DB_UNAVAILABLE"
_CODE_DB_INCOMPATIBLE = "OPERATIONAL_STATUS_DB_INCOMPATIBLE"
_CODE_DB_CORRUPT = "OPERATIONAL_STATUS_DB_CORRUPT"
_NODE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

try:
    from sensor_buzz_status import CalibrationReviewRequired, PiMapUnavailable, buzz_scopes, sample_timestamp, save_pi_map
    from sensor_config import NUM_CHANNELS, filter_cached_probes, normalize_sensor_map, TERRARIUM_ID_RE
except ImportError:  # imported as part of the 'sensors' package (e.g. in the test suite)
    from sensors.sensor_buzz_status import CalibrationReviewRequired, PiMapUnavailable, buzz_scopes, sample_timestamp, save_pi_map
    from sensors.sensor_config import NUM_CHANNELS, filter_cached_probes, normalize_sensor_map, TERRARIUM_ID_RE
try:
    from sensor_config_authority import (SensorConfigTransientError, SensorConfigAuthorityError,
                                         load_effective_config, load_active_assignments, resolve_config_source)
except ImportError:
    from sensors.sensor_config_authority import (SensorConfigTransientError, SensorConfigAuthorityError,
                                                 load_effective_config, load_active_assignments, resolve_config_source)

try:
    CONFIG_SOURCE = resolve_config_source()
except SensorConfigAuthorityError as error:
    if __name__ == "__main__":
        raise SystemExit(78) from error
    raise

@asynccontextmanager
async def lifespan(_app):
    if CONFIG_SOURCE == "server":
        try:
            load_effective_config(DB_PATH)
        except SensorConfigTransientError as error:
            raise SystemExit(75) from error
        except SensorConfigAuthorityError as error:
            raise SystemExit(78) from error
    yield


app = FastAPI(title="Terrarium Pi Sensor API (V5)", version="5.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "PUT", "POST", "DELETE"],
    allow_headers=["*"],
)

if __package__:
    from .sensor_install_paths import configured_data_root
else:
    from sensor_install_paths import configured_data_root

BASE_DIR = configured_data_root()
DB_PATH = os.path.join(BASE_DIR, "data/sensor_log.db")
LATEST_PATH_TEMPLATE = os.path.join(BASE_DIR, "data/latest_reading_{}.json")
SENSOR_MAP_PATH = os.path.join(BASE_DIR, "config/sensor_map.json")
DETECTED_CHANNELS_PATH = os.path.join(BASE_DIR, "data/detected_channels.json")


def validate_terrarium(t: str) -> str:
    """Terrarium ids are filesystem-safe slugs; reject anything else to avoid path traversal."""
    t = (t or "").strip().lower()
    if not TERRARIUM_ID_RE.match(t):
        raise HTTPException(status_code=400, detail="Invalid terrarium identifier.")
    return t


def get_db_connection():
    conn = sqlite3.connect(DB_PATH)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.row_factory = sqlite3.Row
    return conn


def _read_json(path, default):
    try:
        if os.path.exists(path):
            with open(path, "r") as f:
                return json.load(f)
    except Exception:
        pass
    return default


@app.get("/api/sensors/latest")
def get_latest(terrarium: str = Query(..., description="Terrarium id")):
    t = validate_terrarium(terrarium)
    latest_file = LATEST_PATH_TEMPLATE.format(t)
    if not os.path.exists(latest_file):
        raise HTTPException(status_code=404, detail=f"No readings logged yet for terrarium: {t}")
    try:
        with open(latest_file, "r") as f:
            latest = json.load(f)
        if CONFIG_SOURCE == 'pi':
            # A cached live or dry-down snapshot may predate the hold. Do not
            # expose the shared value or any aggregate that included it.
            raw = {}
            if os.path.exists(SENSOR_MAP_PATH):
                with open(SENSOR_MAP_PATH, encoding='utf-8') as handle:
                    raw = json.load(handle)
            readings = latest.get('probes', {})
            if filter_cached_probes(raw, t, readings):
                latest['probes'] = readings
                latest['computed'] = {}
            for reading in readings.values():
                if isinstance(reading, dict):
                    reading.pop('_review', None)
        return latest
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to read cache for {t}: {e}")


@app.get("/api/sensors/history")
def get_history(
    start: str = Query(..., description="Start ISO datetime"),
    end: str = Query(..., description="End ISO datetime"),
    terrarium: str = Query(..., description="Terrarium id"),
):
    t = validate_terrarium(terrarium)
    try:
        datetime.fromisoformat(start)
        datetime.fromisoformat(end)
    except ValueError:
        raise HTTPException(status_code=400, detail="Dates must be in ISO format (YYYY-MM-DDTHH:MM:SS).")

    conn = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        # Exclusive upper bound (< ?) avoids sqlite float-string truncation exclusions.
        cursor.execute(
            """
            SELECT timestamp, label, temp_c, humidity_pct, heater_active
            FROM sensor_samples
            WHERE terrarium = ? AND timestamp >= ? AND timestamp < ?
            ORDER BY timestamp ASC
            """,
            (t, start, end),
        )
        rows = cursor.fetchall()
        # Reconstruct one record per timestamp with its probes keyed by label.
        by_ts = {}
        order = []
        for r in rows:
            ts = r["timestamp"]
            if ts not in by_ts:
                by_ts[ts] = {"timestamp": ts, "heater_active": False, "probes": {}}
                order.append(ts)
            if r["heater_active"]:
                by_ts[ts]["heater_active"] = True
            label = r["label"]
            if label:  # empty label = heater marker row (no probe reading)
                by_ts[ts]["probes"][label] = {"temp_c": r["temp_c"], "humidity_pct": r["humidity_pct"]}
        return [by_ts[ts] for ts in order]
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database query failed: {e}")
    finally:
        if conn is not None:
            conn.close()


@app.post("/api/sensors/history/exists")
def history_exists(payload: dict = Body(...)):
    """Normalise the proposed sensor map exactly as PUT /map will persist it, then annotate each
    probe with how many stored samples its FINAL (terrarium, label) already has.

    History is keyed by (terrarium, label) — not channel — and normalisation auto-disambiguates
    duplicate labels (appending the channel). The dashboard must therefore base its keep/purge
    prompt on these normalised labels; otherwise it could warn about — or purge — the wrong series
    (e.g. an unchanged probe that keeps "Warm Side" while a new probe becomes "Warm Side (ch1)").
    """
    probes = normalize_sensor_map(payload)
    conn = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        out = []
        for p in probes:
            row = cursor.execute(
                "SELECT COUNT(*) AS c, MAX(timestamp) AS last FROM sensor_samples WHERE terrarium = ? AND label = ?",
                (p["terrarium"], p["label"]),
            ).fetchone()
            out.append({
                "channel": p["channel"],
                "terrarium": p["terrarium"],
                "label": p["label"],
                **({'requires_confirmation': True} if p.get('requires_confirmation') else {}),
                "count": row["c"] if row else 0,
                "last": row["last"] if row else None,
            })
        return {"probes": out}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"History existence check failed: {e}")
    finally:
        if conn is not None:
            conn.close()


def _purge_requested_history(purge_targets, probes):
    """Delete stored samples for the requested (terrarium, label) series, but ONLY for labels that
    exist in the just-saved normalised map. Restricting to the saved map's own labels means a purge
    can never delete an unrelated or still-active series. Atomic: either all requested deletes commit
    or (on error) none do."""
    if not isinstance(purge_targets, list) or not purge_targets:
        return []
    valid_pairs = {(p["terrarium"], p["label"]) for p in probes}
    purged = []
    conn = get_db_connection()
    try:
        cursor = conn.cursor()
        done = set()
        for t in purge_targets:
            if not isinstance(t, dict):
                continue
            terr = (t.get("terrarium") or "").strip().lower()
            label = (t.get("label") or "").strip()
            key = (terr, label)
            if key in done or key not in valid_pairs:
                continue
            done.add(key)
            cursor.execute("DELETE FROM sensor_samples WHERE terrarium = ? AND label = ?", (terr, label))
            purged.append({"terrarium": terr, "label": label, "deleted": cursor.rowcount})
        conn.commit()
        return purged
    finally:
        conn.close()


@app.get("/api/sensors/map")
def get_map():
    """Return the current probe assignment map (channel -> terrarium + label)."""
    return {"probes": normalize_sensor_map(_read_json(SENSOR_MAP_PATH, {}))}


@app.post("/api/sensors/map/normalize")
def normalize_map_preview(payload: dict = Body(...)):
    """Preview the exact normalized probe map without reading history or persisting the map."""
    return {"probes": normalize_sensor_map(payload)}


@app.put("/api/sensors/map")
def put_map(payload: dict = Body(...)):
    """Replace the probe assignment map. The daemon picks up changes on its next cycle.

    Optionally accepts a `purge` list of {terrarium, label} series whose history should be deleted.
    The map is written FIRST and the purge applied afterwards in the SAME request, so history is
    never cleared without the assignment change that reuses the label (and a failed map write leaves
    history intact). Purge targets are restricted to the saved map's normalised labels.
    """
    if CONFIG_SOURCE == "server":
        raise HTTPException(status_code=409, detail={"code": "SENSOR_CONFIG_SERVER_AUTHORITATIVE", "message": "Sensor configuration is server-authoritative."})
    probes = normalize_sensor_map(payload)
    try:
        save_pi_map(SENSOR_MAP_PATH, probes, confirmation=payload.get('confirmed_calibration'), purge=payload.get('purge'))
    except CalibrationReviewRequired as exc:
        raise HTTPException(status_code=409, detail={'code': 'SENSOR_CALIBRATION_REVIEW_REQUIRED',
                            'message': 'Verify the affected labels and calibration on the sensor hub before saving.'}) from exc
    except PiMapUnavailable as exc:
        raise HTTPException(status_code=503, detail={"code": "SENSOR_MAP_UNAVAILABLE"}) from exc
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to write sensor map: {e}")

    result = {"probes": probes, "purged": []}
    try:
        result["purged"] = _purge_requested_history(payload.get("purge"), probes)
    except Exception as e:
        # The map is already saved (the primary effect); report the purge failure without failing the
        # whole request. Leftover history simply means the reused label keeps its old data; the user
        # can purge again. This never deletes data without the assignment change having been applied.
        result["purge_error"] = str(e)
    return result


@app.get("/api/sensors/scan")
def scan():
    """Report which multiplexer channels have a live probe and how each is assigned, so the
    dashboard can show detected-but-unassigned probes for the user to claim and label."""
    detected = _read_json(DETECTED_CHANNELS_PATH, [])
    detected = sorted({int(c) for c in detected if isinstance(c, (int, float))}) if isinstance(detected, list) else []
    assigned = {p["channel"]: p for p in normalize_sensor_map(_read_json(SENSOR_MAP_PATH, {}))}

    channels = []
    for ch in range(NUM_CHANNELS):
        entry = assigned.get(ch)
        channels.append({
            "channel": ch,
            "detected": ch in detected,
            "terrarium": entry["terrarium"] if entry else None,
            "label": entry["label"] if entry else None,
            **({'requires_confirmation': True} if entry and entry.get('requires_confirmation') else {}),
        })
    return {
        "detected_channels": detected,
        "channels": channels,
        "unassigned_detected": [ch for ch in detected if ch not in assigned],
    }


def _open_db_ro(db_path: str) -> sqlite3.Connection:
    """Open the sensor SQLite database read-only via URI mode.

    Raises HTTPException 503 when the database is absent or transiently
    unavailable, and 500 when the database is corrupt or incompatible.
    Never creates the database or any schema.
    """
    path_uri = _uri_quote(db_path, safe="/")
    try:
        conn = sqlite3.connect(f"file:{path_uri}?mode=ro", uri=True)
    except sqlite3.OperationalError as exc:
        # mode=ro raises OperationalError("unable to open database file") when
        # the file does not exist; CANTOPEN similarly maps to unavailability.
        raise HTTPException(
            status_code=503,
            detail={"code": _CODE_DB_UNAVAILABLE, "message": "Sensor database is unavailable."},
        ) from exc
    except sqlite3.Error as exc:
        raise HTTPException(
            status_code=500,
            detail={"code": _CODE_DB_CORRUPT, "message": "Sensor database could not be opened."},
        ) from exc
    return conn


def _check_samples_schema(conn: sqlite3.Connection) -> bool:
    """Return True when sensor_samples exists and has the expected columns, False otherwise."""
    rows = conn.execute("PRAGMA table_info(sensor_samples)").fetchall()
    if not rows:
        return False
    columns = {row[1] for row in rows}
    return {"timestamp", "terrarium", "label"}.issubset(columns)


def _check_transition_ops_schema(conn: sqlite3.Connection) -> bool:
    """Return True when the transition operations table exists with the expected columns."""
    rows = conn.execute(f"PRAGMA table_info({_TRANSITION_OPS_TABLE})").fetchall()
    if not rows:
        return False
    columns = {row[1] for row in rows}
    return {"operation_id", "node_id", "state"}.issubset(columns)


@app.get("/api/sensors/operational-status")
def get_operational_status(buzz: bool = False, check: str = ""):
    """Read-only operational audit of the sensor subsystem.

    Reports allowlisted SQLite metadata. Buzz also verifies the effective Pi-managed map. Never
    includes credentials, calibration values, sensor readings, revision
    payloads, private paths, URLs, or logs.

    Fails closed with a stable code/status when the database is missing,
    corrupt, or schema-incompatible.
    """
    if buzz and not re.fullmatch(r"[0-9a-f]{32}", check):
        raise HTTPException(status_code=400, detail={"code": "OPERATIONAL_STATUS_INVALID_CHECK"})

    # --- Static / env-derived flags (no I/O, always safe to report) ---------
    sender_enabled: bool = os.getenv("SENSOR_OUTBOX_SENDER_ENABLED", "1") == "1"
    config_sync_enabled: bool = os.getenv("SENSOR_CONFIG_SYNC_ENABLED", "") == "1"
    node_id: str | None = os.getenv("SENSOR_NODE_ID") or None

    if node_id is not None and not _NODE_ID_RE.fullmatch(node_id):
        raise HTTPException(
            status_code=500,
            detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Node identity is incompatible."},
        )

    # --- DB reads (fail closed on any DB problem) ----------------------------
    conn = _open_db_ro(DB_PATH)
    try:
        try:
            conn.execute("BEGIN")
        except sqlite3.Error as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_CORRUPT, "message": "Sensor database is unreadable."},
            ) from exc

        # Schema guard: fail hard on incompatible assignment table.
        try:
            assignments = load_active_assignments(conn)
        except SensorConfigAuthorityError as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Assignment authority is incompatible."},
            ) from exc

        try:
            active_scopes = [
                {"terrarium_id": assignment["terrarium_id"], "label": assignment["label"],
                 "channel": json.loads(bytes.fromhex(assignment["config_hex"]).decode("utf-8"))["channel"]}
                for assignment in assignments
            ]
        except (KeyError, TypeError, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Assignment projection is incompatible."},
            ) from exc

        # Per-active-scope latest sample timestamp (only when table is compatible).
        has_samples = False
        try:
            has_samples = _check_samples_schema(conn)
        except sqlite3.Error as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_CORRUPT, "message": "Sample schema query failed."},
            ) from exc
        if not has_samples:
            raise HTTPException(
                status_code=500,
                detail={
                    "code": _CODE_DB_INCOMPATIBLE,
                    "message": "Sample table schema is incompatible.",
                },
            )

        try:
            if buzz:
                active_scopes = buzz_scopes(conn, assignments, active_scopes, SENSOR_MAP_PATH if CONFIG_SOURCE == "pi" else None)
            else:
                for scope in active_scopes:
                    timestamp = conn.execute(
                        "SELECT MAX(timestamp) FROM sensor_samples WHERE terrarium = ? AND label = ?",
                        (scope["terrarium_id"], scope["label"]),
                    ).fetchone()[0]
                    scope["latest_sample_timestamp"] = sample_timestamp(timestamp)
        except PiMapUnavailable as exc:
            raise HTTPException(status_code=503, detail={"code": "OPERATIONAL_STATUS_MAP_UNAVAILABLE"}) from exc
        except (ValueError, TypeError, OverflowError) as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Sample timestamp is incompatible."},
            ) from exc
        except sqlite3.Error as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_CORRUPT, "message": "Sample query failed."},
            ) from exc

        # Transition state counts.
        transition_state_counts: dict[str, int] | None = None
        transition_unresolved_count: int | None = None
        has_transition = False
        try:
            has_transition = _check_transition_ops_schema(conn)
        except sqlite3.Error as exc:
            raise HTTPException(
                status_code=500,
                detail={"code": _CODE_DB_CORRUPT, "message": "Transition schema query failed."},
            ) from exc
        if not has_transition:
            raise HTTPException(
                status_code=500,
                detail={
                    "code": _CODE_DB_INCOMPATIBLE,
                    "message": "Transition table schema is incompatible.",
                },
            )

        if has_transition:
            try:
                node_rows = conn.execute(
                    f"SELECT DISTINCT node_id FROM {_TRANSITION_OPS_TABLE} "
                    "WHERE node_id IS NOT NULL ORDER BY node_id"
                ).fetchall()
                authority_node_ids = [row[0] for row in node_rows]
                if any(not isinstance(value, str) or not _NODE_ID_RE.fullmatch(value)
                       for value in authority_node_ids):
                    raise HTTPException(
                        status_code=500,
                        detail={
                            "code": _CODE_DB_INCOMPATIBLE,
                            "message": "Node identity is incompatible.",
                        },
                    )
                if len(authority_node_ids) > 1:
                    raise HTTPException(
                        status_code=500,
                        detail={
                            "code": _CODE_DB_INCOMPATIBLE,
                            "message": "Node identity is ambiguous.",
                        },
                    )
                if authority_node_ids and node_id is not None and authority_node_ids[0] != node_id:
                    raise HTTPException(
                        status_code=500,
                        detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Node identity is inconsistent."},
                    )
                if authority_node_ids:
                    node_id = authority_node_ids[0]
                count_rows = conn.execute(
                    f"SELECT state, COUNT(*) FROM {_TRANSITION_OPS_TABLE} GROUP BY state"
                ).fetchall()
                counts = {state: 0 for state in _TRANSITION_STATES}
                for state, count in count_rows:
                    if state not in counts:
                        raise HTTPException(
                            status_code=500,
                            detail={"code": _CODE_DB_INCOMPATIBLE, "message": "Transition state is incompatible."},
                        )
                    counts[state] = count
                transition_state_counts = counts
                # Blocked operations remain unresolved for operator action.
                unresolved_row = conn.execute(
                    f"SELECT COUNT(*) FROM {_TRANSITION_OPS_TABLE} "
                    "WHERE state IS NULL OR state <> 'committed'"
                ).fetchone()
                transition_unresolved_count = unresolved_row[0] if unresolved_row else 0
            except sqlite3.Error as exc:
                raise HTTPException(
                    status_code=500,
                    detail={"code": _CODE_DB_CORRUPT, "message": "Transition query failed."},
                ) from exc

    except HTTPException:
        raise
    except sqlite3.Error as exc:
        raise HTTPException(
            status_code=500,
            detail={"code": _CODE_DB_CORRUPT, "message": "Sensor database read failed."},
        ) from exc
    finally:
        conn.close()

    return {
        **({"buzz_check": check} if buzz else {}),
        "config_source": CONFIG_SOURCE,
        "sender_enabled": sender_enabled,
        "config_sync_enabled": config_sync_enabled,
        "node_id": node_id,
        "active_scopes": active_scopes,
        "transition": {
            "available": has_transition,
            "state_counts": transition_state_counts,
            "unresolved_count": transition_unresolved_count,
        },
    }


@app.get("/api/sensors/health")
def get_health(terrarium: str = Query(..., description="Terrarium id")):
    t = validate_terrarium(terrarium)
    latest_file = LATEST_PATH_TEMPLATE.format(t)
    health = {
        "status": "healthy",
        "terrarium": t,
        "timestamp": datetime.now().isoformat(),
        "db_size_bytes": os.path.exists(DB_PATH) and os.path.getsize(DB_PATH) or 0,
        "latest_file_exists": os.path.exists(latest_file),
    }
    if health["latest_file_exists"]:
        mtime = os.path.getmtime(latest_file)
        health["last_update_age_seconds"] = round(time.time() - mtime, 1)
        if health["last_update_age_seconds"] > 1200:
            health["status"] = "stale"
    else:
        health["status"] = "offline/uninitialized"
    return health


def main(uvicorn_run=None):
    if CONFIG_SOURCE == "server":
        try:
            load_effective_config(DB_PATH)
        except SensorConfigTransientError as error:
            raise SystemExit(75) from error
        except SensorConfigAuthorityError as error:
            raise SystemExit(78) from error
    if uvicorn_run is None:
        import uvicorn
        uvicorn_run = uvicorn.run
    uvicorn_run("sensor_api:app", host="0.0.0.0", port=8080)


if __name__ == "__main__":
    main()
