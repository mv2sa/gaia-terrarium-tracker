"""Byte exact Python implementation of the Node assignment canonical contract."""

import hashlib
import hmac
import json
import math
import re
from decimal import Decimal

MAX_SAFE = 9007199254740991
MAX_CONFIG = 512
MAX_CALIBRATION = 128
ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
HEX = re.compile(r"^[0-9a-f]{64}$")
UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


class V3Error(ValueError):
    """Invalid assignment contract value."""


def _exact(value, keys):
    if not isinstance(value, dict) or tuple(value) != tuple(keys):
        raise V3Error("unexpected keys")


def _string(value, trim=False, limit=64, allow_controls=False):
    if not isinstance(value, str):
        raise V3Error("string required")
    if trim:
        value = value.strip("\t\n\r ")
    count = 0
    for char in value:
        code = ord(char)
        if (not allow_controls and (code < 0x20 or code == 0x7f)) or 0xD800 <= code <= 0xDFFF:
            raise V3Error("invalid string")
        count += 1
    if not count or (limit != float("inf") and count > limit):
        raise V3Error("string length")
    return value


def machine_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise V3Error("invalid machine id")
    return value


def terrarium(value):
    value = _string(value, True)
    value = value.lower()
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value):
        raise V3Error("invalid terrarium")
    return value


def label(value):
    return _string(value, True)


def _hash(value):
    if not isinstance(value, str) or not HEX.fullmatch(value):
        raise V3Error("invalid hash")
    return value


def _safe(value):
    if isinstance(value, bool) or not isinstance(value, int) or not -MAX_SAFE <= value <= MAX_SAFE:
        raise V3Error("unsafe integer")
    return value


def encode(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(_safe(value))
    if isinstance(value, float):
        if not math.isfinite(value) or value == 0:
            raise V3Error("unsupported number")
        if value == int(value) and abs(value) <= MAX_SAFE:
            return str(int(value))
        raise V3Error("unsupported number")
    if isinstance(value, str):
        _string(value, False, 10**18, True)
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(encode(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(encode(key) + ":" + encode(item) for key, item in value.items()) + "}"
    raise V3Error("unsupported JSON value")


def bytes_for(value, *, lf=False, limit=None):
    raw = (encode(value) + ("\n" if lf else "")).encode("utf-8")
    if limit is not None and len(raw) > limit:
        raise V3Error("document too large")
    return raw


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def length_prefix(*parts):
    return b"".join(len(part).to_bytes(8, "big") + part for part in parts)


def inner_signature(secret, domain, *parts):
    values = [domain.encode()] + [part.encode() if isinstance(part, str) else part for part in parts]
    return hmac.new(secret, length_prefix(*values), hashlib.sha256).hexdigest()


def _strict_load(raw):
    if not isinstance(raw, bytes) or raw.startswith(b"\xef\xbb\xbf"):
        raise V3Error("invalid UTF-8 JSON")
    try:
        text = raw.decode("utf-8")
        def pairs(items):
            result = {}
            for key, value in items:
                if key in result:
                    raise V3Error("duplicate key")
                result[key] = value
            return result
        value = json.loads(text, object_pairs_hook=pairs,
                           parse_constant=lambda value: (_ for _ in ()).throw(V3Error(value)))
    except V3Error:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise V3Error("invalid JSON") from error
    if bytes_for(value) != raw:
        raise V3Error("noncanonical JSON")
    return value


def parse(raw, keys=None):
    value = _strict_load(raw)
    if keys is not None:
        _exact(value, keys)
    return value


def _revision(value, kind):
    _exact(value, ("id", "sha256", "payload"))
    machine_id(value["id"])
    payload = _string(value["payload"], False, 10**18, True)
    if len(payload.encode()) > (MAX_CALIBRATION if kind == "calibration" else MAX_CONFIG):
        raise V3Error("revision too large")
    if sha256(payload.encode()) != _hash(value["sha256"]):
        raise V3Error("revision hash mismatch")
    return value


POINTER_KEYS = ("terrarium_id", "label", "producer_id", "generation_id", "fence", "config_revision", "calibration_revision")


def _js_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise V3Error("invalid calibration")
    if value == 0:
        return "0"
    absolute = abs(value)
    text = repr(float(value)).lower()
    if 1e-6 <= absolute < 1e21:
        fixed = format(Decimal(text), "f")
        return fixed.rstrip("0").rstrip(".") if "." in fixed else fixed
    mantissa, exponent = text.split("e")
    mantissa = mantissa.rstrip("0").rstrip(".")
    return f"{mantissa}e{'+' if int(exponent) >= 0 else '-'}{abs(int(exponent))}"


def _strict_calibration(payload):
    try:
        value = json.loads(payload)
    except json.JSONDecodeError as error:
        raise V3Error("invalid calibration") from error
    if tuple(value) != ("temp_offset_c", "humidity_offset_pct"):
        raise V3Error("invalid calibration")
    expected = '{"temp_offset_c":' + _js_number(value["temp_offset_c"]) + ',"humidity_offset_pct":' + _js_number(value["humidity_offset_pct"]) + '}'
    if expected != payload:
        raise V3Error("noncanonical calibration")


def _legacy_config(payload, scope, channel):
    expected = "{\n  \"terrarium\": " + encode(scope[0]) + ",\n  \"label\": " + encode(scope[1]) + f",\n  \"channel\": {channel}\n}}\n"
    return payload == expected


def _legacy_calibration(payload):
    number = r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?"
    match = re.fullmatch(rf'\{{\n  "temp_offset_c": ({number}),\n  "humidity_offset_pct": ({number})\n\}}\n', payload)
    return bool(match and all(math.isfinite(float(item)) for item in match.groups()))


def pointer(value):
    _exact(value, POINTER_KEYS)
    if terrarium(value["terrarium_id"]) != value["terrarium_id"] or label(value["label"]) != value["label"]:
        raise V3Error("pointer scope is not canonical")
    machine_id(value["producer_id"])
    machine_id(value["generation_id"])
    fence = _safe(value["fence"])
    if fence < 1:
        raise V3Error("invalid fence")
    config = _revision(value["config_revision"], "config")
    calibration = _revision(value["calibration_revision"], "calibration")
    try:
        cfg = json.loads(config["payload"])
    except json.JSONDecodeError as error:
        raise V3Error("invalid config") from error
    if not isinstance(cfg, dict) or not isinstance(cfg.get("channel"), int) or isinstance(cfg.get("channel"), bool) or not 0 <= cfg["channel"] <= 7 or cfg.get("terrarium") != value["terrarium_id"] or cfg.get("label") != value["label"]:
        raise V3Error("config scope mismatch")
    strict_config = tuple(cfg) == ("channel", "terrarium", "label") and bytes_for(cfg) == config["payload"].encode()
    legacy_config = tuple(cfg) == ("terrarium", "label", "channel") and _legacy_config(config["payload"], (value["terrarium_id"], value["label"]), cfg["channel"])
    try:
        _strict_calibration(calibration["payload"])
        strict_calibration = True
    except V3Error:
        strict_calibration = False
    legacy_calibration = _legacy_calibration(calibration["payload"])
    if not ((strict_config and strict_calibration) or (legacy_config and legacy_calibration)):
        raise V3Error("mixed revision profiles")
    return value


def _profile(value):
    config = value["config_revision"]["payload"]
    calibration = value["calibration_revision"]["payload"]
    cfg = json.loads(config)
    strict_config = tuple(cfg) == ("channel", "terrarium", "label") and bytes_for(cfg) == config.encode()
    legacy_config = tuple(cfg) == ("terrarium", "label", "channel") and _legacy_config(config, (value["terrarium_id"], value["label"]), cfg["channel"])
    try:
        _strict_calibration(calibration)
        strict_calibration = True
    except V3Error:
        strict_calibration = False
    legacy_calibration = _legacy_calibration(calibration)
    if strict_config and strict_calibration:
        return "strict"
    if legacy_config and legacy_calibration:
        return "legacy"
    raise V3Error("mixed revision profiles")


def pointer_sort(values):
    return sorted(values, key=lambda item: (item["terrarium_id"].encode(), item["label"].encode()))


def _pointers(values):
    if not isinstance(values, list) or len(values) > 8:
        raise V3Error("invalid pointers")
    result = [pointer(item) for item in values]
    ordered = pointer_sort(result)
    if result != ordered or len({(x["terrarium_id"], x["label"]) for x in result}) != len(result):
        raise V3Error("pointers unsorted or duplicated")
    return result


def entry(value):
    _exact(value, ("terrarium_id", "label", "old", "new"))
    scope = (terrarium(value["terrarium_id"]), label(value["label"]))
    if scope != (value["terrarium_id"], value["label"]):
        raise V3Error("entry scope is not canonical")
    for side in (value["old"], value["new"]):
        if side is not None:
            pointer(side)
            if (side["terrarium_id"], side["label"]) != scope:
                raise V3Error("entry scope mismatch")
    if value["old"] is None and value["new"] is None:
        raise V3Error("empty entry")
    return value


def _entries(values, kind):
    if not isinstance(values, list) or len(values) > 8:
        raise V3Error("invalid entries")
    result = [entry(item) for item in values]
    for item in result:
        old, new = item["old"], item["new"]
        if kind == "retained" and (old is None or new is None or old != new):
            raise V3Error("invalid retained entry")
        if kind == "replaced" and (old is None or new is None or old["producer_id"] != new["producer_id"] or old["generation_id"] == new["generation_id"] or new["fence"] <= old["fence"]):
            raise V3Error("invalid replaced entry")
        if kind == "added" and (old is not None or new is None or new["fence"] != 1):
            raise V3Error("invalid added entry")
        if kind == "removed" and (old is None or new is not None):
            raise V3Error("invalid removed entry")
    if result != sorted(result, key=lambda x: (x["terrarium_id"].encode(), x["label"].encode())):
        raise V3Error("unsorted entries")
    return result


def operation_set(intent, retained, replaced, added, removed):
    if intent not in ("save", "start_fresh"):
        raise V3Error("invalid intent")
    value = {"intent": intent, "retained": _entries(retained, "retained"), "replaced": _entries(replaced, "replaced"), "added": _entries(added, "added"), "removed": _entries(removed, "removed")}
    scopes = [(x["terrarium_id"], x["label"]) for key in value if key != "intent" for x in value[key]]
    if len(scopes) != len(set(scopes)) or len(scopes) > 8:
        raise V3Error("operation scopes invalid")
    if intent == "start_fresh" and (value["added"] or value["removed"]):
        raise V3Error("invalid start_fresh")
    for item in value["replaced"]:
        if intent == "start_fresh":
            if item["old"]["config_revision"] != item["new"]["config_revision"] or item["old"]["calibration_revision"] != item["new"]["calibration_revision"]:
                raise V3Error("start_fresh revisions differ")
        elif _profile(item["new"]) != "strict":
            raise V3Error("save replacement must be strict")
    for item in value["added"]:
        if _profile(item["new"]) != "strict":
            raise V3Error("added pointer must be strict")
    return bytes_for(value)


def operation(value):
    keys = ("operation_id", "node_id", "intent", "base_version", "desired_version", "request_sha256", "created_at", "published_at", "retained", "replaced", "added", "removed", "operation_set_sha256")
    _exact(value, keys)
    if not UUID4.fullmatch(value["operation_id"]):
        raise V3Error("invalid operation")
    machine_id(value["node_id"])
    _hash(value["base_version"])
    _hash(value["desired_version"])
    _hash(value["request_sha256"])
    _hash(value["operation_set_sha256"])
    if _safe(value["created_at"]) < 0 or _safe(value["published_at"]) < 0:
        raise V3Error("invalid timestamp")
    canonical_set = json.loads(operation_set(value["intent"], value["retained"], value["replaced"], value["added"], value["removed"]))
    if sha256(bytes_for(canonical_set)) != value["operation_set_sha256"]:
        raise V3Error("operation set hash mismatch")
    return {**value, **canonical_set}


def authorization_artifact(value):
    _exact(value, ("contract_version", "operation_id", "node_id", "intent", "request_sha256", "operation_set_sha256", "old_set", "new_set", "expires_at"))
    if value["contract_version"] != "bw07-config-activation-v1" or not UUID4.fullmatch(value["operation_id"]) or value["intent"] not in ("save", "start_fresh") or value["expires_at"] != MAX_SAFE:
        raise V3Error("invalid authorization")
    machine_id(value["node_id"])
    _hash(value["request_sha256"])
    _hash(value["operation_set_sha256"])
    _pointers(value["old_set"])
    _pointers(value["new_set"])
    return value


def grant_artifact(value):
    _exact(value, ("contract_version", "operation_id", "node_id", "authorization_sha256", "operation_set_sha256", "old_set", "new_set", "granted_at_ms", "expires_at"))
    if value["contract_version"] != "bw07-config-fence-grant-v1" or not UUID4.fullmatch(value["operation_id"]) or value["expires_at"] != MAX_SAFE or _safe(value["granted_at_ms"]) < 0:
        raise V3Error("invalid grant")
    machine_id(value["node_id"])
    _hash(value["authorization_sha256"])
    _hash(value["operation_set_sha256"])
    _pointers(value["old_set"])
    _pointers(value["new_set"])
    return value


def fetch_request(node_id, allow_publish):
    if not isinstance(allow_publish, bool):
        raise V3Error("allow_publish must be boolean")
    return bytes_for({"mode": "config-transition-fetch", "protocol_version": "v3", "node_id": machine_id(node_id), "allow_publish": allow_publish}, limit=1024)


def ack_request(node_id, operation_id, request_sha256, operation_set_sha256, staged):
    if not UUID4.fullmatch(operation_id):
        raise V3Error("invalid operation")
    staged = _pointers(staged)
    return bytes_for({"mode": "config-transition-ack", "protocol_version": "v3", "node_id": machine_id(node_id), "operation_id": operation_id, "request_sha256": _hash(request_sha256), "operation_set_sha256": _hash(operation_set_sha256), "staged": staged}, limit=16 * 1024)


def receipt_payload(operation_id, request_sha256, operation_set_sha256, authorization_sha256, grant_sha256, retained, new, old_seals, local_committed_at):
    if not UUID4.fullmatch(operation_id):
        raise V3Error("invalid operation")
    seals = list(old_seals)
    if len(seals) > 8:
        raise V3Error("too many seals")
    for seal in seals:
        _exact(seal, ("terrarium_id", "label", "producer_id", "generation_id", "final_sequence"))
        if terrarium(seal["terrarium_id"]) != seal["terrarium_id"] or label(seal["label"]) != seal["label"]:
            raise V3Error("noncanonical seal scope")
        machine_id(seal["producer_id"])
        machine_id(seal["generation_id"])
        if _safe(seal["final_sequence"]) < 0:
            raise V3Error("invalid seal")
    seals.sort(key=lambda x: (x["producer_id"].encode(), x["generation_id"].encode()))
    if len({(x["producer_id"], x["generation_id"]) for x in seals}) != len(seals):
        raise V3Error("duplicate seals")
    if _safe(local_committed_at) < 0:
        raise V3Error("invalid commit time")
    return bytes_for({"contract_version": "bw07-config-transition-receipt-v1", "operation_id": operation_id, "request_sha256": _hash(request_sha256), "operation_set_sha256": _hash(operation_set_sha256), "authorization_sha256": _hash(authorization_sha256), "grant_sha256": _hash(grant_sha256), "retained": _pointers(retained), "new": _pointers(new), "old_seals": seals, "local_committed_at": local_committed_at}, lf=True, limit=32 * 1024)


def receipt_request(node_id, operation_id, receipt, signer_id, secret):
    if isinstance(receipt, bytes):
        try:
            receipt = receipt.decode("utf-8")
        except UnicodeDecodeError as error:
            raise V3Error("invalid receipt request") from error
    if not isinstance(receipt, str) or not receipt.endswith("\n") or not machine_id(signer_id):
        raise V3Error("invalid receipt request")
    if not UUID4.fullmatch(operation_id):
        raise V3Error("invalid operation")
    try:
        parsed = parse(receipt[:-1].encode())
        expected = receipt_payload(parsed["operation_id"], parsed["request_sha256"], parsed["operation_set_sha256"], parsed["authorization_sha256"], parsed["grant_sha256"], parsed["retained"], parsed["new"], parsed["old_seals"], parsed["local_committed_at"])
    except (V3Error, KeyError, TypeError) as error:
        raise V3Error("invalid receipt request") from error
    if expected.decode() != receipt or parsed["operation_id"] != operation_id:
        raise V3Error("invalid receipt request")
    digest = sha256(receipt.encode())
    signature = inner_signature(secret, "bw07-config-transition-receipt-v1", operation_id, digest)
    return bytes_for({"mode": "config-transition-receipt", "protocol_version": "v3", "node_id": machine_id(node_id), "operation_id": operation_id, "receipt": receipt, "receipt_sha256": digest, "signing_credential_id": signer_id, "signature": signature}, limit=32 * 1024)
