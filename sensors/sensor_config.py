"""Shared sensor-mapping helpers (no hardware imports).

Both the daemon and the FastAPI service use these to read/normalise the sensor map, so the
API process never needs to import the Adafruit/board hardware libraries.
"""
import re

NUM_CHANNELS = 8

# Terrarium ids are filesystem-safe slugs. The daemon embeds them in cache file paths
# (latest_reading_<id>.json), so anything else (slashes, "..", uppercase) is rejected to
# prevent path traversal and keep ids consistent with the dashboard registry.
TERRARIUM_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def is_valid_terrarium_id(terrarium) -> bool:
    return bool(TERRARIUM_ID_RE.match(str(terrarium or "")))


def normalize_sensor_map(raw):
    """Coerce arbitrary map JSON into a clean list of {channel, terrarium, label} dicts.

    Rules:
    * invalid entries (bad/out-of-range channel, missing or non-slug terrarium id) are dropped;
    * the last assignment for a given channel wins (one probe per physical channel);
    * preserve the historical single suffix; if the result is still shared, every affected
      channel requires keeper confirmation before sampling.
    The result is sorted by channel.
    """
    if isinstance(raw, dict):
        probes = raw.get("probes", [])
    elif isinstance(raw, list):
        probes = raw
    else:
        probes = []

    by_channel = {}
    for entry in probes if isinstance(probes, list) else []:
        if not isinstance(entry, dict):
            continue
        try:
            channel = int(entry.get("channel"))
        except (TypeError, ValueError):
            continue
        if channel < 0 or channel >= NUM_CHANNELS:
            continue
        terrarium = str(entry.get("terrarium", "")).strip().lower()
        if not TERRARIUM_ID_RE.match(terrarium):
            continue
        label = str(entry.get("label", "")).strip()
        by_channel[channel] = {
            "channel": channel,
            "terrarium": terrarium,
            "label": label or f"Probe {channel}",
        }
        if entry.get('requires_confirmation') is True:
            by_channel[channel]['requires_confirmation'] = True

    result = [by_channel[c] for c in sorted(by_channel)]

    # Replay the historical single-suffix pass first. A later raw label may
    # already have its own suffixed history because an earlier probe took it.
    reserved = {}
    for probe in result:
        key = (probe["terrarium"], probe["label"])
        if key in reserved and not probe.get('requires_confirmation'):
            probe["label"] += f" (ch{probe['channel']})"
            key = (probe["terrarium"], probe["label"])
            if key in reserved:
                reserved[key]["requires_confirmation"] = True
                probe["requires_confirmation"] = True
        reserved[key] = probe

    return result


def review_marker(raw, probe):
    reviews = raw.get('calibration_reviews', {}) if isinstance(raw, dict) else {}
    group = reviews.get(probe['terrarium'], {}) if isinstance(reviews, dict) else None
    if not isinstance(group, dict):
        raise ValueError('Invalid calibration review group.')
    marker = group.get(probe['label'])
    if marker is not None and (not isinstance(marker, str) or not re.fullmatch('[0-9a-f]{32}', marker)):
        raise ValueError('Invalid calibration review marker.')
    return marker


def filter_cached_probes(raw, terrarium, readings):
    """A shared sample cannot become evidence for a keeper-selected owner on map save."""
    masked = False
    probes = [p for p in normalize_sensor_map(raw) if p['terrarium'] == terrarium]
    for probe in probes:
        try:
            probe['_review'] = review_marker(raw, probe)
        except ValueError:
            probe['requires_confirmation'] = True
    reviews = raw.get('calibration_reviews', {}) if isinstance(raw, dict) else {}
    if not isinstance(reviews, dict) or terrarium in reviews or any(p.get('requires_confirmation') for p in probes):
        # Both physical probes may receive new names, leaving the old shared
        # key unassigned. It cannot be presented as a third current probe.
        for label in readings.keys() - {p['label'] for p in probes}:
            del readings[label]
            masked = True
    for probe in probes:
        label = probe['label']
        review = probe.get('_review')
        reading = readings.get(label) or {}
        if probe.get('requires_confirmation') or (review and reading.get('_review') != review):
            fault = 'CALIBRATION_REVIEW_REQUIRED' if probe.get('requires_confirmation') else 'AWAITING_NEW_SAMPLE'
            readings[label] = {'temp_c': None, 'humidity_pct': None, 'fault_code': fault}
            masked = True
    return masked
