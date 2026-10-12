"""Canonical sensor-event payload serialization shared with the Node server."""

import hashlib
import json
import math

PAYLOAD_VERSION = "sensor-event-payload-v1"
COMBINING_RANGES = (
    (0x0300, 0x036F), (0x1AB0, 0x1AFF), (0x1DC0, 0x1DFF),
    (0x20D0, 0x20FF), (0xFE00, 0xFE0F), (0xFE20, 0xFE2F),
    (0xE0100, 0xE01EF),
)
_KEYS = (
    "version", "event_type", "producer_id", "generation_id", "sequence", "terrarium_id", "label",
    "config_revision_id", "calibration_revision_id", "observed_at_utc", "original_timestamp",
    "source_timezone", "raw_value", "raw_unit", "calibrated_value", "calibrated_unit",
    "heater_state", "heater_reason", "gap_range_end", "gap_reason",
)


class SensorEventCanonicalError(ValueError):
    """Raised when a payload cannot be represented by the canonical format."""


def _number(value):
    if isinstance(value, int):
        try:
            value = float(value)
        except OverflowError as error:
            raise SensorEventCanonicalError(
                "Canonical payload contains an unsupported value."
            ) from error
    if not math.isfinite(value) or (value == 0.0 and math.copysign(1.0, value) < 0):
        raise SensorEventCanonicalError("Canonical payload contains an unsupported value.")
    text = repr(value)
    if "e" not in text:
        if text.endswith(".0"):
            return text[:-2]
        mantissa, exponent = text, 0
    else:
        mantissa, exponent_text = text.split("e")
        exponent = int(exponent_text)
    digits = mantissa.replace(".", "")
    sign = ""
    if digits.startswith("-"):
        sign, digits = "-", digits[1:]
    decimal_position = (mantissa.lstrip("-").find(".") if "." in mantissa else len(mantissa.lstrip("-"))) + exponent
    decimal_exponent = exponent + len(mantissa.lstrip("-").split(".")[0]) - 1
    if -6 <= decimal_exponent < 21:
        if decimal_position <= 0:
            return f"{sign}0.{('0' * -decimal_position)}{digits}"
        if decimal_position >= len(digits):
            return f"{sign}{digits}{'0' * (decimal_position - len(digits))}"
        return f"{sign}{digits[:decimal_position]}.{digits[decimal_position:]}"
    exp_sign = "+" if exponent >= 0 else "-"
    # repr already supplies the shortest significant digits; only normalize e notation.
    return f"{sign}{digits[0]}{('.' + digits[1:]) if len(digits) > 1 else ''}e{exp_sign}{abs(exponent)}"


def json_stringify_string(value):
    """Return one string encoded exactly as JavaScript ``JSON.stringify`` emits it.

    Explicit UTF-16 surrogate pairs are combined and lone surrogates are rejected so callers can
    safely use the result in byte-exact Node/Python protocol payloads.
    """
    combined = []
    index = 0
    while index < len(value):
        codepoint = ord(value[index])
        if 0xD800 <= codepoint <= 0xDBFF and index + 1 < len(value):
            low = ord(value[index + 1])
            if 0xDC00 <= low <= 0xDFFF:
                combined.append(chr(0x10000 + ((codepoint - 0xD800) << 10) + low - 0xDC00))
                index += 2
                continue
        if 0xD800 <= codepoint <= 0xDFFF:
            raise SensorEventCanonicalError("Canonical payload contains an unsupported value.")
        combined.append(value[index])
        index += 1
    value = "".join(combined)
    if any(start <= ord(character) <= end for character in value for start, end in COMBINING_RANGES):
        raise SensorEventCanonicalError("Canonical payload contains an unsupported value.")
    escaped = []
    short_escapes = {
        "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t",
        '"': '\\"', "\\": "\\\\",
    }
    index = 0
    while index < len(value):
        character = value[index]
        codepoint = ord(character)
        if character in short_escapes:
            escaped.append(short_escapes[character])
        elif codepoint < 0x20:
            escaped.append(f"\\u{codepoint:04x}")
        else:
            escaped.append(character)
        index += 1
    return '"' + "".join(escaped) + '"'


def _string(value):
    """Backward-compatible private alias for the public protocol string encoder."""
    return json_stringify_string(value)


def _scalar(value):
    if value is None or isinstance(value, bool):
        return "null" if value is None else ("true" if value else "false")
    if isinstance(value, str):
        return _string(value)
    if isinstance(value, (int, float)):
        return _number(value)
    raise SensorEventCanonicalError("Canonical payload contains an unsupported value.")


def canonicalize_sensor_payload(payload):
    if not isinstance(payload, dict):
        raise SensorEventCanonicalError("Canonical payload must be an object.")
    values = []
    for key in _KEYS:
        values.append(f'{json.dumps(key)}:{_scalar(PAYLOAD_VERSION if key == "version" else payload.get(key))}')
    return "{" + ",".join(values) + "}"


def hash_sensor_payload(payload):
    return hashlib.sha256(canonicalize_sensor_payload(payload).encode("utf-8")).hexdigest()
