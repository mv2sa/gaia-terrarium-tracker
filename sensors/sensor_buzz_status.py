"""Read a bounded projection of the active probe generation for monitoring checks."""

import fcntl
import hashlib
import json
import logging
import os
import re
import sqlite3
import uuid
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path

if __package__:
    from .sensor_config import normalize_sensor_map, review_marker
else:
    from sensor_config import normalize_sensor_map, review_marker


class PiMapUnavailable(ValueError):
    """The effective Pi-managed inventory could not be proven."""


class PiMapMissing(PiMapUnavailable):
    """No previous map exists at this path."""


class CalibrationReviewRequired(PiMapUnavailable):
    """The keeper must reconcile every shared label against the current map."""


def _digest(parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def _scope(probe):
    return probe["channel"], probe["terrarium"], probe["label"]


def read_pi_map(path, *, strict=True, include_reviews=False):
    """Read channel selection and its capture binding from the same map snapshot."""
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
            stat = os.fstat(handle.fileno())
        entries = raw.get("probes") if isinstance(raw, dict) else raw
        probes = normalize_sensor_map(entries)
        if not isinstance(entries, list) or len(probes) != len(entries):
            if not strict:
                return probes  # Preserve ordinary acquisition without asserting lineage.
            raise ValueError("Invalid Pi map.")
    except FileNotFoundError as exc:
        if not os.path.lexists(path):
            raise PiMapMissing("Pi assignment map not initialized.") from exc
        raise PiMapUnavailable("Pi assignment map unavailable.") from exc
    except (OSError, ValueError, TypeError) as exc:
        raise PiMapUnavailable("Pi assignment map unavailable.") from exc
    saved = raw.get("buzz_bindings") if isinstance(raw, dict) else None
    # Legacy maps become independently identifiable without rewriting them. A subsequent
    # API save carries forward each unchanged scope's original binding.
    for probe in probes:
        scope = _scope(probe)
        token = saved.get(_digest(scope)) if isinstance(saved, dict) else None
        valid = isinstance(token, str) and re.fullmatch(r"(?:[0-9]{1,19}\.(?:[0-9]{1,19}|unknown)\.)?[0-9a-f]{32}", token)
        if isinstance(raw, dict) and "buzz_bindings" in raw and not valid:
            if strict:
                raise PiMapUnavailable("Pi assignment binding unavailable.")
            return normalize_sensor_map(entries)
        probe["pi_map_binding"] = token if valid else _digest([stat.st_dev, stat.st_ino, scope])[:32]
        try:
            review = review_marker(raw, probe)
        except ValueError as exc:
            if strict:
                raise PiMapUnavailable('Calibration review unavailable.') from exc
            probe['requires_confirmation'] = True
            continue
        if review:
            probe['_review'] = review
    if include_reviews:
        return probes, raw.get('calibration_reviews', {}) if isinstance(raw, dict) else {}
    return probes


def _check_calibration_review(current, probes, confirmation, purge):
    if any(p.get('requires_confirmation') for p in probes):
        raise CalibrationReviewRequired()
    pending = [p for p in current if p.get('requires_confirmation')]
    if not pending:
        if confirmation is not None:
            raise CalibrationReviewRequired()
        return
    # Require an explicit choice for each affected physical input. A normal
    # map save, including a round trip of the GET response, cannot resolve it.
    proposed = {p['channel']: p for p in probes}
    if purge or len(proposed) != len(current):
        raise CalibrationReviewRequired()
    expected = []
    for old in current:
        new = proposed.get(old['channel'])
        if not new or new['terrarium'] != old['terrarium']:
            raise CalibrationReviewRequired()
        if old.get('requires_confirmation'):
            expected.append({**new, 'previous_label': old['label']})
        elif new['label'] != old['label']:
            raise CalibrationReviewRequired()
    if not isinstance(confirmation, list) or json.dumps(confirmation, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise CalibrationReviewRequired()


def save_pi_map(path, probes, *, confirmation=None, purge=None):
    """Keep a binding across unrelated edits and replace it on removal or reassignment."""
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            current, reviews = read_pi_map(path, include_reviews=True)
        except PiMapMissing:
            current, reviews = [], {}
        _check_calibration_review(current, probes, confirmation, purge)
        previous = {_scope(p): p['pi_map_binding'] for p in current if not p.get('requires_confirmation')}
        # A second edit can retire both confirmed assignments before the next
        # capture. Retain the original and chosen labels even on an empty map;
        # only a new reading carrying its own marker can supersede that cache.
        for item in confirmation or []:
            group = reviews.setdefault(item['terrarium'], {})
            group.setdefault(item['previous_label'], uuid.uuid4().hex)
            group[item['label']] = uuid.uuid4().hex
        bindings = {}
        for probe in probes:
            scope = _scope(probe)
            bindings[_digest(scope)] = previous.get(scope) or uuid.uuid4().hex
        temp = f"{path}.{uuid.uuid4().hex}.tmp"
        handle = open(temp, "x", encoding="utf-8")
        try:
            with handle:
                document = {"probes": probes, "buzz_bindings": bindings}
                if reviews:
                    document['calibration_reviews'] = reviews
                json.dump(document, handle, indent=2)
            os.replace(temp, path)
        finally:
            Path(temp).unlink(missing_ok=True)
    finally:
        os.close(fd)


def sample_timestamp(value):
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Invalid sample timestamp.")
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Sample timestamp has no timezone.")
    return instant.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def capture_binding(scope, assignment, source, pi_token):
    """Qualify a selected physical channel by its authority, incarnation and canonical generation."""
    if not isinstance(assignment, Mapping) or not all(assignment.get(key) for key in ("producer_id", "generation_id")):
        return None
    if not isinstance(assignment.get("fence"), int) or source not in ("pi", "server") or (source == "pi" and not pi_token):
        return None
    return _digest([source, scope, pi_token, assignment["producer_id"], assignment["generation_id"], assignment["fence"]])


def capture_bindings(entries, assignments, source):
    result = {}
    for entry in entries:
        scope = _scope(entry)
        supplied = assignments.get((entry["terrarium"], entry["label"]))
        if isinstance(supplied, (tuple, list)) and len(supplied) == 3:
            result[entry["label"]] = capture_binding(scope, supplied[0], source, entry.get("pi_map_binding"))
    return result


def record_capture(conn, sample_id, binding):
    """Attach the selected map to this exact row in its existing mapped-capture transaction."""
    if not binding:
        return
    try:
        # A restored pre-Buzz database can accept its first proven capture without a restart.
        conn.execute("CREATE TABLE IF NOT EXISTS sensor_sample_buzz_bindings "
                     "(sample_id INTEGER PRIMARY KEY, binding TEXT NOT NULL)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_buzz_binding ON sensor_sample_buzz_bindings(binding,sample_id)")
        conn.execute("CREATE TRIGGER IF NOT EXISTS sensor_sample_buzz_unbind AFTER DELETE ON sensor_samples "
                     "BEGIN DELETE FROM sensor_sample_buzz_bindings WHERE sample_id=OLD.id; END")
        conn.execute("INSERT INTO sensor_sample_buzz_bindings(sample_id,binding) VALUES (?,?)", (sample_id, binding))
    except sqlite3.Error:
        if not conn.in_transaction:
            raise  # SQLite rolled back the capture itself. Use the daemon's local history fallback.
        logging.warning("Probe capture binding unavailable; retaining the mapped sensor reading.")


def mapped_sample(conn, assignment, binding):
    """Never attribute an old, unmapped or heater-only observation to an active probe."""
    producer, generation = assignment["producer_id"], assignment["generation_id"]
    scope = (assignment["terrarium_id"], assignment["label"])
    tables, = conn.execute("SELECT count(*) FROM sqlite_master WHERE type='table' "
                           "AND name IN ('sensor_sample_event_map','sensor_sample_buzz_bindings')").fetchone()
    if tables != 2:
        return None, None
    params = {"producer": producer, "generation": generation, "terrarium": scope[0], "label": scope[1], "binding": binding}
    reading = conn.execute(
        "SELECT s.id,s.timestamp,m.sequence FROM sensor_sample_buzz_bindings b "
        "CROSS JOIN sensor_samples s ON s.id=b.sample_id CROSS JOIN sensor_sample_event_map m ON m.sample_id=s.id "
        "WHERE b.binding=:binding AND m.producer_id=:producer AND m.generation_id=:generation "
        "AND m.event_type='reading' AND s.terrarium=:terrarium AND s.label=:label AND s.heater_active=0 "
        "AND ((m.projection_name='temperature' AND typeof(s.temp_c) IN ('integer','real')) "
        "OR (m.projection_name='humidity' AND typeof(s.humidity_pct) IN ('integer','real'))) "
        "ORDER BY b.sample_id DESC,m.sequence DESC LIMIT 1", params,
    ).fetchone()
    if not reading:
        return None, None
    # The daemon preserves local samples even when it cannot produce a mapped event.
    # An unbound later reading makes acquisition unknown until a new mapped reading arrives.
    later = conn.execute(
        "SELECT 1 FROM sensor_samples AS s NOT INDEXED WHERE id>:id AND terrarium=:terrarium AND label=:label "
        "AND heater_active=0 AND (temp_c IS NOT NULL OR humidity_pct IS NOT NULL) "
        "AND NOT EXISTS (SELECT 1 FROM sensor_sample_buzz_bindings b WHERE b.sample_id=s.id AND b.binding<>:binding) LIMIT 1",
        {**params, "id": reading[0]},
    ).fetchone()
    if later:
        return None, None
    return reading[1], reading[2]


def buzz_scopes(conn, assignments, scopes, pi_map_path):
    # The outbox generation belongs to the logical probe. Each authority separately
    # selects the physical channel, which must match the binding made at capture.
    authority = {(row["terrarium_id"], row["label"]): row for row in assignments}
    bindings = ({_scope(probe): probe["pi_map_binding"] for probe in read_pi_map(pi_map_path) if not probe.get('requires_confirmation')}
                if pi_map_path else {(row["channel"], row["terrarium_id"], row["label"]): None for row in scopes})
    result = []
    for scope, binding in bindings.items():
        channel, terrarium, label = scope
        assignment = authority.get((terrarium, label))
        authority_identity = _digest([assignment["producer_id"], assignment["generation_id"], assignment["fence"]]) if assignment else None
        identity = authority_identity
        capture = capture_binding(scope, assignment, "pi" if pi_map_path else "server", binding)
        stamp, sequence = mapped_sample(conn, assignment, capture) if capture else (None, None)
        try:
            stamp = sample_timestamp(stamp)
        except (ValueError, TypeError, OverflowError):
            stamp = None
        if binding is not None:
            identity = _digest([scope, binding, authority_identity])
        result.append({"channel": channel, "terrarium_id": terrarium, "label": label,
                       "assignment_identity": identity, "authority_identity": authority_identity,
                       "latest_sample_timestamp": stamp, "latest_sample_sequence": sequence})
    return result
