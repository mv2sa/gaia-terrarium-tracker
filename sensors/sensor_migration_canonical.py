"""Canonical JSON, UTF-8 ordering, identity, and timestamp primitives for BW-07 migration.

Structurally independent: imports only the standard library. The parser/validator half lives in
sensor_migration_contract.py, which re-exports these names for backward compatibility.
"""

import hashlib
import json
import math
import re as _re
import struct
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# ---------------------------------------------------------------------------
# Frozen constants
# ---------------------------------------------------------------------------

DOMAIN_LEGACY_EVENT = "bw07-legacy-event-v2"
DOMAIN_CANONICAL_EVENT_ID = "bw07-canonical-event-id-v1"

# Frozen projection names: sensor_samples
PROJ_TEMPERATURE = "temperature"
PROJ_HUMIDITY = "humidity"
PROJ_HEATER_MARKER = "heater-marker"
SENSOR_SAMPLES_PROJECTIONS = (PROJ_TEMPERATURE, PROJ_HUMIDITY, PROJ_HEATER_MARKER)

# Frozen projection names: sensor_readings predecessor columns (in frozen order)
SENSOR_READINGS_PROJECTIONS = (
    "upper-perch-temperature",
    "upper-perch-humidity",
    "shaded-canopy-temperature",
    "shaded-canopy-humidity",
    "mid-tier-temperature",
    "mid-tier-humidity",
    "forest-floor-temperature",
    "forest-floor-humidity",
)

# Frozen table rank: sensor_readings rows come before sensor_samples rows
TABLE_RANK = {"sensor_readings": 0, "sensor_samples": 1}

# DST policy tokens exactly as hashed into the dry-run id
DST_POLICY_REJECT_REJECT = "ambiguous-reject_nonexistent-reject"
DST_POLICY_EARLIER_REJECT = "ambiguous-earlier_nonexistent-reject"
DST_POLICY_LATER_REJECT = "ambiguous-later_nonexistent-reject"
VALID_DST_POLICIES = frozenset({
    DST_POLICY_REJECT_REJECT,
    DST_POLICY_EARLIER_REJECT,
    DST_POLICY_LATER_REJECT,
})

# Timestamp classification results
TS_VALID = "valid"
TS_AMBIGUOUS = "ambiguous"
TS_NONEXISTENT = "nonexistent"
TS_MALFORMED = "malformed"

# Contract versions
CONTRACT_ALLOCATION_POLICY = "bw07-pr3a-allocation-policy-v2"
CONTRACT_SOURCE_MAPPING_PROOF = "bw07-pr3a-source-mapping-proof-v1"
CONTRACT_PREMAP_EVIDENCE = "bw07-pr3a-premap-evidence-v2"
CONTRACT_DRY_RUN_REPORT = "bw07-pr3a-dry-run-report-v1"
CONTRACT_METADATA = "bw07-pr3a-metadata-v2"
CONTRACT_SENTINEL_REVISION = "bw07-legacy-sentinel-revision-v1"
CONTRACT_DRY_RUN_ID = "bw07-pr3-dry-run-v3"
CONTRACT_FINAL_METADATA = "bw07-pr3a-metadata-v3"
CONTRACT_FINAL_DRY_RUN_ID = "bw07-pr3-dry-run-v4"

# Safe integer bounds (JavaScript's Number.MAX_SAFE_INTEGER)
_MAX_SAFE_INT = 9007199254740991


# ---------------------------------------------------------------------------
# Migration-blocking errors
# ---------------------------------------------------------------------------

class MigrationBlockingError(ValueError):
    """Raised for any condition that blocks PR3a publication."""


# ---------------------------------------------------------------------------
# Canonical JSON + LF serialization
# ---------------------------------------------------------------------------

def _check_scalar(value, path=""):
    """Recursively verify only Unicode scalar values, safe numbers, and allowed types."""
    if value is None:
        return
    if isinstance(value, bool):
        raise MigrationBlockingError(f"Boolean at {path!r} is not permitted in retained artifacts.")
    if isinstance(value, int):
        if not (-_MAX_SAFE_INT <= value <= _MAX_SAFE_INT):
            raise MigrationBlockingError(
                f"Integer {value!r} at {path!r} is outside JavaScript safe range."
            )
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise MigrationBlockingError(
                f"Non-finite float {value!r} at {path!r} is not permitted."
            )
        return
    if isinstance(value, str):
        # Artifact strings accept every Unicode scalar, including combining marks.
        # This is deliberately independent from sensor-event-payload validation.
        if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
            raise MigrationBlockingError(
                f"String at {path!r} contains a lone surrogate."
            )
        return
    if isinstance(value, list):
        for idx, item in enumerate(value):
            _check_scalar(item, f"{path}[{idx}]")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            _check_scalar(key, f"{path}.key:{key!r}")
            _check_scalar(item, f"{path}.{key}")
        return
    raise MigrationBlockingError(f"Unsupported type {type(value).__name__!r} at {path!r}.")


def _encode_string_no_normalization(value):
    """Encode a JSON string exactly: literal UTF-8 non-ASCII, minimal escapes, no normalization."""
    _check_scalar(value)
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def canonical_json_bytes(obj):
    """Serialize obj to canonical UTF-8 JSON bytes + LF.

    Rules:
    - compact (no optional whitespace), separators (",", ":")
    - non-ASCII scalars emitted as literal UTF-8 (ensure_ascii=False)
    - control chars, quote, and backslash use minimal JSON escapes
    - no Unicode normalization
    - integers/floats validated for safe range / finite
    - exactly one trailing LF
    """
    _check_scalar(obj)
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    try:
        return (text + "\n").encode("utf-8")
    except UnicodeEncodeError as exc:
        raise MigrationBlockingError("Canonical JSON contains a non-scalar string.") from exc


def _reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise MigrationBlockingError(f"Duplicate JSON key {key!r}.")
        result[key] = value
    return result


def _parse_canonical_json(raw_bytes, artifact):
    """Parse an artifact and require its bytes to be the exact canonical form."""
    if not isinstance(raw_bytes, (bytes, bytearray)):
        raise MigrationBlockingError(f"{artifact} must be bytes.")
    raw = bytes(raw_bytes)
    if raw.startswith(b"\xef\xbb\xbf") or raw.count(b"\n") != 1 or not raw.endswith(b"\n"):
        raise MigrationBlockingError(f"{artifact} must contain exactly one trailing LF and no BOM.")
    try:
        text = raw.decode("utf-8")
        value = json.loads(text, object_pairs_hook=_reject_duplicate_keys,
                           parse_constant=lambda token: (_ for _ in ()).throw(
                               MigrationBlockingError(f"Invalid JSON constant {token!r}.")))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MigrationBlockingError(f"{artifact} JSON parse failed: {exc}") from exc
    if canonical_json_bytes(value) != raw:
        raise MigrationBlockingError(f"{artifact} is not canonical JSON.")
    return value


def canonical_json_sha256(obj):
    """Return lowercase SHA-256 hex of canonical_json_bytes(obj)."""
    return hashlib.sha256(canonical_json_bytes(obj)).hexdigest()


# ---------------------------------------------------------------------------
# UTF-8 byte comparators
# ---------------------------------------------------------------------------

def utf8_bytes_key(s):
    """Sort key: exact UTF-8 byte sequence of string s (unsigned lexicographic)."""
    return s.encode("utf-8")


def utf8_bytes_less(a, b):
    """True iff UTF-8(a) < UTF-8(b) unsigned lexicographically."""
    return a.encode("utf-8") < b.encode("utf-8")


def utf8_sort(iterable, key=None, *, reverse=False):
    """Sort strings by their exact UTF-8 byte sequence."""
    if key is None:
        return sorted(iterable, key=lambda s: s.encode("utf-8"), reverse=reverse)
    return sorted(iterable, key=lambda item: key(item).encode("utf-8"), reverse=reverse)


def utf8_sort_by_components(*component_fns):
    """Return a sort-key function that sorts by multiple UTF-8 component byte sequences."""
    def key(item):
        return tuple(fn(item).encode("utf-8") for fn in component_fns)
    return key


# ---------------------------------------------------------------------------
# Length-prefixed preimage construction
# ---------------------------------------------------------------------------

def _lp(*parts):
    """Concatenate length-prefixed parts: each part is (u64 big-endian byte length) + bytes."""
    result = bytearray()
    for part in parts:
        if isinstance(part, str):
            part = part.encode("utf-8")
        result += struct.pack(">Q", len(part))
        result += part
    return bytes(result)


# ---------------------------------------------------------------------------
# Legacy event identity derivation
# ---------------------------------------------------------------------------

def legacy_id(source_namespace, table_name, pk_kind, pk_bytes, projection_name):
    """Derive the lowercase 64-char SHA-256 legacy event identity.

    pk_kind: "sqlite-integer" or "sqlite-text"
    pk_bytes: bytes (minimal decimal ASCII for integer PK; exact BLOB bytes for text PK)
    """
    if pk_kind not in ("sqlite-integer", "sqlite-text"):
        raise MigrationBlockingError(f"Unknown pk_kind: {pk_kind!r}")
    preimage = _lp(
        DOMAIN_LEGACY_EVENT,
        source_namespace,
        table_name,
        pk_kind,
        pk_bytes,
        projection_name,
    )
    return hashlib.sha256(preimage).hexdigest()


def legacy_id_samples(source_namespace, row_id, projection_name):
    """Derive legacy_id for a sensor_samples row (integer PK)."""
    if not isinstance(row_id, int) or isinstance(row_id, bool) or row_id <= 0:
        raise MigrationBlockingError(
            f"sensor_samples primary key must be a positive integer; got {row_id!r}"
        )
    pk_bytes = str(row_id).encode("ascii")  # minimal unsigned decimal, no leading zeros
    return legacy_id(source_namespace, "sensor_samples", "sqlite-integer", pk_bytes, projection_name)


def legacy_id_readings(source_namespace, timestamp_blob_bytes, projection_name):
    """Derive legacy_id for a sensor_readings row (text PK as exact BLOB bytes)."""
    if not isinstance(timestamp_blob_bytes, (bytes, bytearray)):
        raise MigrationBlockingError(
            "sensor_readings primary key bytes must be bytes/bytearray."
        )
    return legacy_id(
        source_namespace, "sensor_readings", "sqlite-text",
        bytes(timestamp_blob_bytes), projection_name,
    )


# ---------------------------------------------------------------------------
# Canonical event_id derivation
# ---------------------------------------------------------------------------

def canonical_event_id(producer_id, generation_id, sequence):
    """Derive the lowercase 64-char SHA-256 canonical event_id.

    Four length-prefixed components:
    1. domain "bw07-canonical-event-id-v1"
    2. producer_id (UTF-8)
    3. generation_id (UTF-8)
    4. sequence as minimal unsigned decimal ASCII
    """
    if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence <= 0:
        raise MigrationBlockingError(
            f"sequence must be a positive integer; got {sequence!r}"
        )
    seq_bytes = str(sequence).encode("ascii")  # minimal decimal, no leading zeros
    preimage = _lp(DOMAIN_CANONICAL_EVENT_ID, producer_id, generation_id, seq_bytes)
    return hashlib.sha256(preimage).hexdigest()


# ---------------------------------------------------------------------------
# Timestamp classification and resolution
# ---------------------------------------------------------------------------

# Accepts naive local ISO strings with 1–6 optional fractional digit groups
_NAIVE_ISO_RE = _re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$"
)
_OFFSET_ISO_RE = _re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2}):(\d{2})$"
)


def _offset_timestamp(value, zone):
    """Return the UTC instant for an exact offset-aware local timestamp, or None."""
    match = _OFFSET_ISO_RE.fullmatch(value)
    if not match:
        return None
    from datetime import datetime, timedelta, timezone as _tz
    year, month, day, hour, minute, second = (int(part) for part in match.groups()[:6])
    fraction, sign, offset_hour, offset_minute = match.groups()[6:]
    if int(offset_hour) > 23 or int(offset_minute) > 59:
        return None
    offset = timedelta(hours=int(offset_hour), minutes=int(offset_minute))
    if sign == "-":
        offset = -offset
    try:
        local = datetime(year, month, day, hour, minute, second,
                         int((fraction or "0").ljust(6, "0")), tzinfo=_tz(offset))
    except ValueError:
        return None
    utc = local.astimezone(_tz.utc)
    zoned = utc.astimezone(zone)
    if zoned.replace(tzinfo=None) != local.replace(tzinfo=None) or zoned.utcoffset() != offset:
        return None
    return utc


def classify_timestamp(naive_iso, iana_timezone):
    """Classify a naive ISO timestamp string relative to iana_timezone.

    Returns one of: TS_VALID, TS_AMBIGUOUS, TS_NONEXISTENT, TS_MALFORMED.
    Never falls back to host timezone.
    """
    if not isinstance(naive_iso, str):
        return TS_MALFORMED
    try:
        zone = ZoneInfo(iana_timezone)
    except (ZoneInfoNotFoundError, KeyError):
        return TS_MALFORMED
    if _offset_timestamp(naive_iso, zone) is not None:
        return TS_VALID
    match = _NAIVE_ISO_RE.fullmatch(naive_iso)
    if not match:
        return TS_MALFORMED
    # Build a naive datetime from parsed components
    year, month, day, hour, minute, second = (int(g) for g in match.groups()[:6])
    frac_str = match.group(7)
    from datetime import datetime, timezone as _tz
    try:
        if frac_str:
            # Pad to 6 digits for microseconds
            micro = int(frac_str.ljust(6, "0"))
            dt_naive = datetime(year, month, day, hour, minute, second, micro)
        else:
            dt_naive = datetime(year, month, day, hour, minute, second)
    except ValueError:
        return TS_MALFORMED

    # Attempt fold=0 and fold=1 to detect ambiguous/nonexistent
    dt0 = dt_naive.replace(tzinfo=zone, fold=0)
    dt1 = dt_naive.replace(tzinfo=zone, fold=1)

    utc0 = dt0.astimezone(_tz.utc)
    utc1 = dt1.astimezone(_tz.utc)

    # Round-trip check: localize and confirm the local time survived
    local0 = utc0.astimezone(zone)
    local1 = utc1.astimezone(zone)

    def _local_matches(local, naive):
        return (local.year == naive.year and local.month == naive.month
                and local.day == naive.day and local.hour == naive.hour
                and local.minute == naive.minute and local.second == naive.second
                and local.microsecond == naive.microsecond)

    rt0 = _local_matches(local0, dt_naive)
    rt1 = _local_matches(local1, dt_naive)

    if rt0 and rt1:
        if utc0 == utc1:
            # fold makes no difference: single valid instant
            return TS_VALID
        # Two distinct UTC instants map to the same local time
        return TS_AMBIGUOUS
    if not rt0 and not rt1:
        # Neither fold survives round-trip: nonexistent gap
        return TS_NONEXISTENT
    # Exactly one fold round-trips
    return TS_VALID


def resolve_timestamp(naive_iso, iana_timezone, dst_policy):
    """Resolve a naive ISO timestamp to a UTC datetime and truncate to milliseconds.

    Returns (utc_datetime, classification) where utc_datetime is timezone-aware UTC.
    Raises MigrationBlockingError for malformed, nonexistent, or ambiguous+reject.
    dst_policy must be one of the three frozen policy tokens.
    """
    if dst_policy not in VALID_DST_POLICIES:
        raise MigrationBlockingError(f"Unknown DST policy: {dst_policy!r}")

    classification = classify_timestamp(naive_iso, iana_timezone)

    if classification == TS_MALFORMED:
        raise MigrationBlockingError(
            f"Malformed timestamp {naive_iso!r} cannot be resolved."
        )
    if classification == TS_NONEXISTENT:
        raise MigrationBlockingError(
            f"Nonexistent timestamp {naive_iso!r} is blocked by all policies."
        )
    if classification == TS_AMBIGUOUS:
        if dst_policy == DST_POLICY_REJECT_REJECT:
            raise MigrationBlockingError(
                f"Ambiguous timestamp {naive_iso!r} blocked by policy {dst_policy!r}."
            )

    from datetime import datetime, timezone as _tz
    zone = ZoneInfo(iana_timezone)
    offset_utc = _offset_timestamp(naive_iso, zone)
    if offset_utc is not None:
        return offset_utc.replace(microsecond=(offset_utc.microsecond // 1000) * 1000), classification
    match = _NAIVE_ISO_RE.fullmatch(naive_iso)
    year, month, day, hour, minute, second = (int(g) for g in match.groups()[:6])
    frac_str = match.group(7)
    if frac_str:
        micro = int(frac_str.ljust(6, "0"))
        dt_naive = datetime(year, month, day, hour, minute, second, micro)
    else:
        dt_naive = datetime(year, month, day, hour, minute, second)

    if classification == TS_AMBIGUOUS:
        # Select fold based on policy
        if dst_policy == DST_POLICY_EARLIER_REJECT:
            # Earlier UTC instant: fold=0 gives the pre-transition (larger UTC offset, earlier UTC)
            dt0 = dt_naive.replace(tzinfo=zone, fold=0)
            dt1 = dt_naive.replace(tzinfo=zone, fold=1)
            utc0 = dt0.astimezone(_tz.utc)
            utc1 = dt1.astimezone(_tz.utc)
            utc = min(utc0, utc1)
        else:  # DST_POLICY_LATER_REJECT: later UTC instant
            dt0 = dt_naive.replace(tzinfo=zone, fold=0)
            dt1 = dt_naive.replace(tzinfo=zone, fold=1)
            utc0 = dt0.astimezone(_tz.utc)
            utc1 = dt1.astimezone(_tz.utc)
            utc = max(utc0, utc1)
    else:
        # TS_VALID — fold=0 is definitive (round-trips correctly)
        dt0 = dt_naive.replace(tzinfo=zone, fold=0)
        utc = dt0.astimezone(_tz.utc)

    # Truncate to milliseconds (floor, not round)
    utc_ms = utc.replace(microsecond=(utc.microsecond // 1000) * 1000)
    return utc_ms, classification


def utc_to_observed_at_str(utc_datetime):
    """Format a UTC datetime as the canonical observed_at_utc string (milliseconds, Z suffix)."""
    return utc_datetime.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc_datetime.microsecond // 1000:03d}Z"
