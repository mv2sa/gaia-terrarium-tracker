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
    * duplicate (terrarium, label) pairs are auto-disambiguated by appending the channel, so
      history (which is keyed by label) never silently drops a probe.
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

    result = [by_channel[c] for c in sorted(by_channel)]

    # Replay the historical single-suffix pass first. A later raw label may
    # already have its own suffixed history because an earlier probe took it.
    reserved = set()
    collisions = []
    for probe in result:
        key = (probe["terrarium"], probe["label"])
        if key in reserved:
            probe["label"] += f" (ch{probe['channel']})"
            key = (probe["terrarium"], probe["label"])
            if key in reserved:
                collisions.append(probe)
        reserved.add(key)

    # Allocate only for the probes that still collide. Never take an identity
    # already assigned by the old reader, including one later in the map.
    for probe in collisions:
        while (probe["terrarium"], probe["label"]) in reserved:
            probe["label"] += f" (ch{probe['channel']})"
        reserved.add((probe["terrarium"], probe["label"]))

    return result
