"""Standalone client for the sensor-authority provisioning protocol v1."""

import hashlib
import hmac
import json
import os
import builtins
import threading
import uuid
from dataclasses import dataclass
from urllib.error import HTTPError
from urllib.request import Request, urlopen

try:
    from sensor_event_payload import json_stringify_string
except ImportError:  # imported as part of the 'sensors' package (e.g. in the test suite)
    from sensors.sensor_event_payload import json_stringify_string

try:
    from sensor_assignment_v3 import (V3Error, ack_request, fetch_request, parse as v3_parse,
                                      receipt_request, sha256 as v3_sha256,
                                      inner_signature, bytes_for as v3_bytes_for,
                                      operation as v3_operation, authorization_artifact,
                                      grant_artifact)
except ImportError:
    from sensors.sensor_assignment_v3 import (V3Error, ack_request, fetch_request, parse as v3_parse,
                                              receipt_request, sha256 as v3_sha256,
                                              inner_signature, bytes_for as v3_bytes_for,
                                              operation as v3_operation, authorization_artifact,
                                              grant_artifact)

PROVISIONING_PATH = "/api/node/v1/provisioning"
PROVISIONING_RESPONSE_LIMIT = 64 * 1024
V3_ACK_RESPONSE_LIMIT = 64 * 1024
_ID = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
_HEX = frozenset("0123456789abcdef")
_ACK_KEYS = ("calibration_revision_id", "calibration_revision_sha256", "config_revision_id",
             "config_revision_sha256", "fence", "generation_id", "label", "mode",
             "producer_id", "terrarium_id")
_ASSIGNMENT_KEYS = ("calibration_revision_id", "calibration_revision_sha256", "config_revision_id",
                    "config_revision_sha256", "fence", "generation_id", "label", "producer_id",
                    "terrarium_id")


class ProvisioningError(ValueError):
    """Raised when a provisioning exchange or local state is invalid."""


@dataclass(frozen=True)
class ValidatedV3Response:
    value: dict
    response_bytes: bytes
    outer_signature: bytes
    signer: str


def decode_credential_secret(value):
    """Decode the exact 32-byte, unpadded base64url credential representation."""
    if not isinstance(value, str) or len(value) != 43:
        raise ProvisioningError("Credential secret must be 43 unpadded base64url characters.")
    try:
        decoded = __import__("base64").b64decode(value + "=", altchars=b"-_", validate=True)
    except (ValueError, __import__("binascii").Error) as error:
        raise ProvisioningError("Credential secret is not valid base64url.") from error
    if len(decoded) != 32 or __import__("base64").urlsafe_b64encode(decoded).decode().rstrip("=") != value:
        raise ProvisioningError("Credential secret encoding is invalid.")
    return decoded


def _machine_id(value):
    return isinstance(value, str) and 1 <= len(value) <= 64 and all(char in _ID for char in value)


def _text(value):
    if not isinstance(value, str) or not value or len(value) > 64:
        return False
    for index, char in enumerate(value):
        code = ord(char)
        if 0xD800 <= code <= 0xDBFF:
            if index + 1 >= len(value) or not 0xDC00 <= ord(value[index + 1]) <= 0xDFFF:
                return False
        elif 0xDC00 <= code <= 0xDFFF:
            if index == 0 or not 0xD800 <= ord(value[index - 1]) <= 0xDBFF:
                return False
    return True


def _json(value):
    if isinstance(value, str):
        return json_stringify_string(value)
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    raise ProvisioningError("Unsupported provisioning JSON value.")


def _object(items):
    return "{" + ",".join(f"{json_stringify_string(key)}:{_json(value)}" for key, value in items) + "}"


def _length_prefixed(*values):
    return b"".join(len(value).to_bytes(8, "big") + value for value in values)


def _verify_activation_authorization(envelope, secret, signer_id):
    if (not isinstance(envelope, dict) or tuple(envelope) != ("artifact", "artifact_sha256", "signature", "signing_credential_id")
            or envelope["signing_credential_id"] != signer_id or not isinstance(envelope["artifact_sha256"], str)
            or not isinstance(envelope["signature"], str) or len(envelope["artifact_sha256"]) != 64
            or len(envelope["signature"]) != 64 or any(char not in _HEX for char in envelope["artifact_sha256"] + envelope["signature"])):
        raise ProvisioningError("Activation authorization invalid.")
    artifact = envelope["artifact"]
    if not isinstance(artifact, str) or not artifact.endswith("\n") or hashlib.sha256(artifact.encode()).hexdigest() != envelope["artifact_sha256"]:
        raise ProvisioningError("Activation authorization invalid.")
    expected = hmac.new(secret, _length_prefixed(b"bw07-staged-activation-v1", envelope["artifact_sha256"].encode("ascii")), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, envelope["signature"]):
        raise ProvisioningError("Activation authorization signature invalid.")
    try:
        payload = json.loads(artifact)
    except json.JSONDecodeError as error:
        raise ProvisioningError("Activation authorization invalid.") from error
    if tuple(payload) != ("contract_version", "activation_id", "node_id", "expires_at", "assignments") or payload["contract_version"] != "bw07-staged-activation-v1" or json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n" != artifact:
        raise ProvisioningError("Activation authorization invalid.")
    return payload


def _headers(secret, credential_id, node_id, provisioning_id, body, nonce):
    digest = hashlib.sha256(body).hexdigest()
    fields = (("protocol_version", "v1"), ("method", "POST"), ("path", PROVISIONING_PATH),
              ("credential_id", credential_id), ("node_id", node_id), ("batch_id", provisioning_id),
              ("generation_id", "provision"), ("fence", "0"), ("body_sha256", digest),
              ("timestamp", str(int(__import__("time").time()))), ("nonce", nonce))
    canonical = "".join(f"{key}:{value}\n" for key, value in fields).encode("utf-8")
    signature = hmac.new(secret, canonical, hashlib.sha256).hexdigest()
    headers = {"X-TT-Protocol-Version": fields[0][1], "X-TT-Method": fields[1][1], "X-TT-Path": fields[2][1],
               "X-TT-Credential-Id": fields[3][1], "X-TT-Node-Id": fields[4][1], "X-TT-Batch-Id": fields[5][1],
               "X-TT-Generation-Id": fields[6][1], "X-TT-Fence": fields[7][1], "X-TT-Body-SHA256": fields[8][1],
               "X-TT-Timestamp": fields[9][1], "X-TT-Nonce": fields[10][1]}
    return headers | {"X-TT-Signature": signature}


def _canonical_response(body):
    if not isinstance(body, dict):
        raise ProvisioningError("Provisioning response JSON invalid.")
    if tuple(body) == ("assignments", "mode", "node_id", "protocol_version"):
        assignments = [_validate_assignment(item) for item in body["assignments"]]
        items = [("assignments", assignments), ("mode", body["mode"]), ("node_id", body["node_id"]), ("protocol_version", body["protocol_version"])]
    elif tuple(body) == ("acknowledged", "generation_id", "label", "mode", "node_id", "producer_id", "protocol_version", "terrarium_id"):
        items = [(key, body[key]) for key in body]
    elif tuple(body) == ("activation_authorization", "active_assignments", "mode", "node_id", "protocol_version", "staged_assignments"):
        for key in ("active_assignments", "staged_assignments"):
            body[key] = [_validate_assignment(item) for item in body[key]]
        items = [(key, body[key]) for key in body]
    else:
        raise ProvisioningError("Provisioning response JSON invalid.")
    return json.dumps(dict(items), ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _response_json(response, secret, provisioning_id, expected_signer_id):
    body = response.read(PROVISIONING_RESPONSE_LIMIT + 1) if hasattr(response, "read") else response.body
    body = body if isinstance(body, bytes) else body.encode("utf-8")
    headers = response.headers
    if len(body) > PROVISIONING_RESPONSE_LIMIT:
        raise ProvisioningError("Provisioning response too large.")
    protocol = headers.get("X-TT-Provisioning-Protocol-Version")
    if protocol not in ("v1", "v2"):
        raise ProvisioningError("Provisioning response protocol invalid.")
    digest = hashlib.sha256(body).hexdigest()
    if headers.get("X-TT-Provisioning-Body-SHA256") != digest:
        raise ProvisioningError("Provisioning response digest mismatch.")
    signer = headers.get("X-TT-Provisioning-Signing-Credential-Id")
    if signer != expected_signer_id:
        raise ProvisioningError("Provisioning response signer invalid.")
    base = f"protocol_version:{protocol}\nmethod:POST\npath:{PROVISIONING_PATH}\nprovisioning_id:{provisioning_id}\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n".encode("utf-8")
    expected = hmac.new(secret, base, hashlib.sha256).hexdigest()
    provided = headers.get("X-TT-Provisioning-Signature", "")
    if not hmac.compare_digest(expected, provided):
        raise ProvisioningError("Provisioning response signature invalid.")
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ProvisioningError("Provisioning response JSON invalid.") from error
    if _canonical_response(parsed) != body:
        raise ProvisioningError("Provisioning response JSON invalid.")
    staged_mode = parsed.get("mode") in ("staged-fetch", "staged-acknowledge")
    if protocol != ("v2" if staged_mode else "v1") or parsed.get("protocol_version") != protocol:
        raise ProvisioningError("Provisioning response protocol invalid.")
    return parsed


def _response_json_v3(response, keyring, active_signer_id, active_signer_secret,
                      provisioning_id, response_limit):
    """Validate a v3 payload in the existing provisioning-v1 response envelope."""
    raw = response.read(response_limit + 1) if hasattr(response, "read") else response.body
    if not isinstance(raw, bytes):
        raw = raw.encode("utf-8")
    if len(raw) > response_limit:
        raise ProvisioningError("Provisioning response too large.")
    headers = response.headers
    protocol = headers.get("X-TT-Provisioning-Protocol-Version")
    if protocol != "v1":
        raise ProvisioningError("Provisioning response protocol invalid.")
    digest = hashlib.sha256(raw).hexdigest()
    signer = headers.get("X-TT-Provisioning-Signing-Credential-Id")
    if (signer != active_signer_id
            or headers.get("X-TT-Provisioning-Body-SHA256") != digest):
        raise ProvisioningError("Provisioning response headers invalid.")
    base = f"protocol_version:v1\nmethod:POST\npath:{PROVISIONING_PATH}\nprovisioning_id:{provisioning_id}\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n".encode("utf-8")
    expected = hmac.new(active_signer_secret, base, hashlib.sha256).hexdigest()
    provided = headers.get("X-TT-Provisioning-Signature", "")
    try:
        provided_bytes = provided if isinstance(provided, bytes) else provided.encode("ascii")
    except (AttributeError, UnicodeEncodeError) as error:
        raise ProvisioningError("Provisioning response signature invalid.") from error
    if not hmac.compare_digest(expected.encode("ascii"), provided_bytes):
        raise ProvisioningError("Provisioning response signature invalid.")
    try:
        parsed = v3_parse(raw)
    except V3Error as error:
        raise ProvisioningError(str(error)) from error
    return ValidatedV3Response(parsed, raw, provided_bytes, signer)


def _validate_assignment(assignment):
    if not isinstance(assignment, dict) or tuple(assignment) != _ASSIGNMENT_KEYS:
        raise ProvisioningError("Provisioning assignment response invalid.")
    if (not _machine_id(assignment["generation_id"]) or not _machine_id(assignment["producer_id"])
            or not _text(assignment["label"]) or not _text(assignment["terrarium_id"])
            or not isinstance(assignment["fence"], int) or isinstance(assignment["fence"], bool)
            or assignment["fence"] < 1 or not isinstance(assignment["config_revision_sha256"], str)
            or not isinstance(assignment["calibration_revision_sha256"], str)
            or len(assignment["config_revision_sha256"]) != 64 or len(assignment["calibration_revision_sha256"]) != 64
            or any(char not in _HEX for char in assignment["config_revision_sha256"] + assignment["calibration_revision_sha256"])):
        raise ProvisioningError("Provisioning assignment response invalid.")
    return assignment


class SensorProvisioningClient:
    def __init__(self, base_url, credential_id, node_id, secret, state_path, *, transport=None,
                 clock=None, nonce_factory=None, fs=None, active_signer_id=None,
                 active_signer_secret=None, lock_factory=None, keyring=None):
        self.base_url = base_url.rstrip("/")
        self.credential_id, self.node_id, self.secret = credential_id, node_id, secret
        self.state_path = state_path
        self.transport = transport or self._transport
        self.clock = clock or __import__("time").time
        self.nonce_factory = nonce_factory or (lambda: os.urandom(32).hex())
        self.fs = fs or os
        self.active_signer_id = active_signer_id or credential_id
        self.active_signer_secret = active_signer_secret or secret
        self.keyring = dict(keyring or {self.active_signer_id: self.active_signer_secret})
        self._lock_factory = lock_factory or threading.Lock
        self._locks = {}
        if not _machine_id(credential_id) or not _machine_id(node_id):
            raise ProvisioningError("Invalid machine identity.")
        if (not _machine_id(self.active_signer_id) or not isinstance(self.active_signer_secret, bytes)
                or len(self.active_signer_secret) != 32
                or any(not _machine_id(key) or not isinstance(value, bytes) or len(value) != 32
                       for key, value in self.keyring.items())):
            raise ProvisioningError("Invalid signer keyring.")

    def _request(self, provisioning_id, body, *, parser=None, response_limit=PROVISIONING_RESPONSE_LIMIT):
        nonce = self.nonce_factory()
        headers = _headers(self.secret, self.credential_id, self.node_id, provisioning_id, body, nonce)
        # The signing helper uses the injected clock's seconds for deterministic callers.
        timestamp = str(int(self.clock()))
        headers["X-TT-Timestamp"] = timestamp
        header_names = ("X-TT-Protocol-Version", "X-TT-Method", "X-TT-Path", "X-TT-Credential-Id", "X-TT-Node-Id", "X-TT-Batch-Id", "X-TT-Generation-Id", "X-TT-Fence", "X-TT-Body-SHA256", "X-TT-Timestamp", "X-TT-Nonce")
        field_names = ("protocol_version", "method", "path", "credential_id", "node_id", "batch_id", "generation_id", "fence", "body_sha256", "timestamp", "nonce")
        fields = [f"{key}:{headers[header]}\n" for key, header in zip(field_names, header_names)]
        headers["X-TT-Signature"] = hmac.new(self.secret, "".join(fields).encode(), hashlib.sha256).hexdigest()
        try:
            response = self.transport("POST", self.base_url + PROVISIONING_PATH, headers, body, 30)
        except HTTPError as error:
            raise ProvisioningError(f"Provisioning HTTP error: {error.code}") from error
        except (TimeoutError, OSError) as error:
            raise ProvisioningError("Provisioning transport failed.") from error
        status = getattr(response, "status", 200)
        if status < 200 or status >= 300:
            raise ProvisioningError(f"Provisioning HTTP error: {status}")
        if parser is not None:
            return parser(response, self.active_signer_secret, provisioning_id, self.active_signer_id, response_limit)
        return _response_json(response, self.active_signer_secret, provisioning_id, self.active_signer_id)

    def _request_v3(self, provisioning_id, body, *, response_limit):
        """POST v3 over the unchanged provisioning-v1 transport envelope."""
        return self._request(
            provisioning_id, body,
            parser=lambda response, _secret, pid, _signer, limit: _response_json_v3(
                response, self.keyring, self.active_signer_id,
                self.active_signer_secret, pid, limit),
            response_limit=response_limit)

    @staticmethod
    def _validate_fetch(result, node_id):
        if tuple(result) != ("mode", "protocol_version", "operation", "operation_sha256", "signing_credential_id", "signature") or result["mode"] != "config-transition-fetch" or result["protocol_version"] != "v3":
            raise ProvisioningError("Invalid v3 fetch response.")
        op_hash = result["operation_sha256"]
        if result["operation"] is None:
            expected_hash = v3_sha256(b"null")
        else:
            try:
                operation = v3_operation(result["operation"])
            except V3Error as error:
                raise ProvisioningError("Invalid v3 operation.") from error
            expected_hash = v3_sha256(v3_bytes_for(operation))
            if operation["node_id"] != node_id:
                raise ProvisioningError("Invalid v3 operation node.")
        if op_hash != expected_hash:
            raise ProvisioningError("Invalid v3 operation hash.")

    def config_transition_fetch(self, provisioning_id, allow_publish):
        return self.config_transition_fetch_with_evidence(provisioning_id, allow_publish).value

    def config_transition_fetch_with_evidence(self, provisioning_id, allow_publish):
        body = fetch_request(self.node_id, allow_publish)
        evidence = self._request_v3(provisioning_id, body, response_limit=16 * 1024)
        result = evidence.value
        self._validate_fetch(result, self.node_id)
        op_hash = result["operation_sha256"]
        pinned = self.keyring.get(result["signing_credential_id"])
        if pinned is None or not hmac.compare_digest(result["signature"], inner_signature(pinned, "bw07-config-transition-fetch-v1", self.node_id, op_hash)):
            raise ProvisioningError("Invalid v3 operation signature.")
        return evidence

    def config_transition_ack(self, provisioning_id, operation, staged):
        return self.config_transition_ack_with_evidence(provisioning_id, operation, staged).value

    def config_transition_ack_with_evidence(self, provisioning_id, operation, staged):
        body = ack_request(self.node_id, operation["operation_id"], operation["request_sha256"], operation["operation_set_sha256"], staged)
        evidence = self._request_v3(provisioning_id, body, response_limit=V3_ACK_RESPONSE_LIMIT)
        result = evidence.value
        expected_keys = ("mode", "protocol_version", "node_id", "operation_id", "operation_set_sha256", "authorization", "grant")
        if tuple(result) != expected_keys or result["mode"] != "config-transition-ack" or result["protocol_version"] != "v3" or result["node_id"] != self.node_id or result["operation_id"] != operation["operation_id"] or result["operation_set_sha256"] != operation["operation_set_sha256"]:
            raise ProvisioningError("Invalid v3 ACK response.")
        envelopes = (("authorization", "bw07-config-activation-v1"), ("grant", "bw07-config-fence-grant-v1"))
        artifacts = {}
        for name, domain in envelopes:
            envelope = result[name]
            if not isinstance(envelope, dict) or tuple(envelope) != ("artifact", "sha256", "signing_credential_id", "signature") or not isinstance(envelope["artifact"], str):
                raise ProvisioningError("Invalid v3 ACK artifact envelope.")
            raw = envelope["artifact"].encode("utf-8")
            if v3_sha256(raw) != envelope["sha256"]:
                raise ProvisioningError("Invalid v3 ACK artifact hash.")
            secret = self.keyring.get(envelope["signing_credential_id"])
            expected = inner_signature(secret, domain, operation["operation_id"], envelope["signing_credential_id"], envelope["sha256"]) if secret else ""
            if not secret or not hmac.compare_digest(expected, envelope["signature"]):
                raise ProvisioningError("Invalid v3 ACK artifact signature.")
            try:
                parsed = v3_parse(raw[:-1]) if raw.endswith(b"\n") else None
                artifacts[name] = authorization_artifact(parsed) if name == "authorization" else grant_artifact(parsed)
            except V3Error as error:
                raise ProvisioningError("Invalid v3 ACK artifact bytes.") from error
        authorization, grant = artifacts["authorization"], artifacts["grant"]
        if result["authorization"]["signing_credential_id"] != result["grant"]["signing_credential_id"]:
            raise ProvisioningError("Invalid v3 ACK artifact signer.")
        expected_staged = sorted([entry["new"] for kind in ("replaced", "added") for entry in operation[kind]], key=lambda item: (item["terrarium_id"].encode(), item["label"].encode()))
        if staged != expected_staged:
            raise ProvisioningError("Invalid v3 ACK staged set.")
        def sort_pointer(item):
            return item["terrarium_id"].encode(), item["label"].encode()
        expected_old = sorted([entry["old"] for kind in ("retained", "replaced", "removed") for entry in operation[kind] if entry["old"] is not None], key=sort_pointer)
        expected_new = sorted([entry["new"] for kind in ("retained", "replaced", "added") for entry in operation[kind] if entry["new"] is not None], key=sort_pointer)
        if authorization.get("operation_id") != operation["operation_id"] or authorization.get("node_id") != self.node_id or authorization.get("intent") != operation["intent"] or authorization.get("request_sha256") != operation["request_sha256"] or authorization.get("operation_set_sha256") != operation["operation_set_sha256"] or authorization.get("old_set") != expected_old or authorization.get("new_set") != expected_new or grant.get("operation_id") != operation["operation_id"] or grant.get("node_id") != self.node_id or grant.get("authorization_sha256") != result["authorization"]["sha256"] or grant.get("operation_set_sha256") != operation["operation_set_sha256"] or grant.get("old_set") != expected_old or grant.get("new_set") != expected_new:
            raise ProvisioningError("Invalid v3 ACK artifact binding.")
        return evidence

    def config_transition_receipt(self, provisioning_id, operation_id, receipt, signer_id=None, signer_secret=None):
        return self.config_transition_receipt_with_evidence(provisioning_id, operation_id, receipt, signer_id, signer_secret).value

    def config_transition_receipt_with_evidence(self, provisioning_id, operation_id, receipt, signer_id=None, signer_secret=None):
        if signer_id is not None or signer_secret is not None:
            if signer_id != self.credential_id or signer_secret != self.secret:
                raise ProvisioningError("Receipt signer must match transport credential.")
        body = receipt_request(self.node_id, operation_id, receipt, self.credential_id, self.secret)
        evidence = self._request_v3(provisioning_id, body, response_limit=4 * 1024)
        result = evidence.value
        receipt_hash = v3_sha256(receipt.encode() if isinstance(receipt, str) else receipt)
        if tuple(result) != ("mode", "protocol_version", "node_id", "operation_id", "receipt_sha256", "committed", "state") or result["mode"] != "config-transition-receipt" or result["protocol_version"] != "v3" or result["node_id"] != self.node_id or result["operation_id"] != operation_id or result["receipt_sha256"] != receipt_hash or not isinstance(result["committed"], bool) or result["state"] not in ("committed", "switched") or result["committed"] != (result["state"] == "committed"):
            raise ProvisioningError("Invalid v3 receipt response.")
        return evidence

    @staticmethod
    def _transport(method, url, headers, body, timeout):
        request = Request(url, data=body, headers={**headers, "Content-Type": "application/json"}, method=method)
        return urlopen(request, timeout=timeout)

    def _state_file(self, assignment):
        try:
            producer_id, generation_id = assignment["producer_id"], assignment["generation_id"]
        except (KeyError, TypeError) as error:
            raise ProvisioningError("Provisioning assignment identity invalid.") from error
        if not _machine_id(producer_id) or not _machine_id(generation_id):
            raise ProvisioningError("Provisioning assignment identity invalid.")
        return os.path.join(self.state_path, f"{producer_id}.{generation_id}.json")

    def _lock_for(self, path):
        return self._locks.setdefault(path, self._lock_factory())

    def _persist(self, path, state):
        self.fs.makedirs(os.path.dirname(path), exist_ok=True)
        temporary = f"{path}.{uuid.uuid4().hex}.tmp"
        with self.fs.fdopen(self.fs.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump(state, handle, separators=(",", ":"))
            handle.flush()
            self.fs.fsync(handle.fileno())
        self.fs.replace(temporary, path)
        directory = os.path.dirname(path)
        directory_fd = self.fs.open(directory, os.O_RDONLY)
        try:
            self.fs.fsync(directory_fd)
        finally:
            self.fs.close(directory_fd)

    def _load_state(self, path):
        try:
            opener = builtins.open if self.fs is os else self.fs.open
            with opener(path, encoding="utf-8") as handle:
                return json.load(handle)
        except (OSError, TypeError, ValueError):
            return None

    def fetch(self, provisioning_id):
        result = self._request(provisioning_id, b'{"mode":"fetch"}')
        if (not isinstance(result, dict) or tuple(result) != ("assignments", "mode", "node_id", "protocol_version")
                or result["mode"] != "fetch" or result["node_id"] != self.node_id
                or result["protocol_version"] != "v1" or not isinstance(result["assignments"], list)):
            raise ProvisioningError("Provisioning fetch response invalid.")
        if len(result["assignments"]) > 16:
            raise ProvisioningError("Provisioning assignment response invalid.")
        return [_validate_assignment(assignment) for assignment in result["assignments"]]

    def staged_fetch(self, provisioning_id):
        result = self._request(provisioning_id, b'{"mode":"staged-fetch"}')
        if (not isinstance(result, dict) or tuple(result) != ("activation_authorization", "active_assignments", "mode", "node_id", "protocol_version", "staged_assignments")
                or result["mode"] != "staged-fetch" or result["node_id"] != self.node_id or result["protocol_version"] != "v2"):
            raise ProvisioningError("Staged provisioning response invalid.")
        active = [_validate_assignment(item) for item in result["active_assignments"]]
        staged = [_validate_assignment(item) for item in result["staged_assignments"]]
        active_scopes = [(item["terrarium_id"], item["label"]) for item in active]
        staged_scopes = [(item["terrarium_id"], item["label"]) for item in staged]
        identities = [(item["producer_id"], item["generation_id"]) for item in active + staged]
        if active_scopes != sorted(active_scopes) or staged_scopes != sorted(staged_scopes) or len(active_scopes) != len(set(active_scopes)) or len(staged_scopes) != len(set(staged_scopes)) or len(set(active_scopes + staged_scopes)) > 16 or len(identities) != len(set(identities)):
            raise ProvisioningError("Staged provisioning response invalid.")
        for next_item in staged:
            prior = [item for item in active if item["terrarium_id"] == next_item["terrarium_id"] and item["label"] == next_item["label"]]
            if len(prior) != 1 or next_item["fence"] <= prior[0]["fence"]:
                raise ProvisioningError("Staged provisioning response invalid.")
        authorization = result["activation_authorization"]
        authorization_path = os.path.join(self.state_path, "staged", "activation-authorization.json")
        if authorization is not None:
            payload = _verify_activation_authorization(authorization, self.active_signer_secret, self.active_signer_id)
            required_keys = ("terrarium_id", "label", "old_producer_id", "old_generation_id", "old_fence", "old_config_revision_id", "old_config_revision_sha256", "old_calibration_revision_id", "old_calibration_revision_sha256", "new_producer_id", "new_generation_id", "new_fence", "new_config_revision_id", "new_config_revision_sha256", "new_calibration_revision_id", "new_calibration_revision_sha256")
            entries = payload.get("assignments")
            if payload["node_id"] != self.node_id or not _machine_id(payload.get("activation_id")) or not isinstance(payload.get("expires_at"), int) or isinstance(payload.get("expires_at"), bool) or payload["expires_at"] <= int(self.clock()) or not isinstance(entries, list) or len(entries) != len(active) or len(entries) != len(staged):
                raise ProvisioningError("Activation authorization invalid.")
            for index, entry in enumerate(entries):
                if not isinstance(entry, dict) or tuple(entry) != required_keys:
                    raise ProvisioningError("Activation authorization invalid.")
                if any(isinstance(entry[key], bool) or not isinstance(entry[key], int) for key in ("old_fence", "new_fence")):
                    raise ProvisioningError("Activation authorization invalid.")
                old, new = active[index], staged[index]
                expected = (old["terrarium_id"], old["label"], old["producer_id"], old["generation_id"], old["fence"], old["config_revision_id"], old["config_revision_sha256"], old["calibration_revision_id"], old["calibration_revision_sha256"], new["producer_id"], new["generation_id"], new["fence"], new["config_revision_id"], new["config_revision_sha256"], new["calibration_revision_id"], new["calibration_revision_sha256"])
                if tuple(entry[key] for key in required_keys) != expected:
                    raise ProvisioningError("Activation authorization invalid.")
            self._persist(authorization_path, {"envelope": authorization, "payload": payload})
        else:
            try:
                self.fs.unlink(authorization_path)
                directory_fd = self.fs.open(os.path.dirname(authorization_path), os.O_RDONLY)
                try:
                    self.fs.fsync(directory_fd)
                finally:
                    self.fs.close(directory_fd)
            except FileNotFoundError:
                pass
        return {"active": active, "staged": staged, "activation_authorization": authorization}

    def staged_acknowledge(self, provisioning_id, assignment, config_bytes, calibration_bytes):
        assignment = _validate_assignment(assignment)
        if hashlib.sha256(config_bytes).hexdigest() != assignment["config_revision_sha256"] or hashlib.sha256(calibration_bytes).hexdigest() != assignment["calibration_revision_sha256"]:
            raise ProvisioningError("Provisioning revision bytes do not match.")
        body = _object((key, "staged-acknowledge" if key == "mode" else assignment[key]) for key in _ACK_KEYS)
        staged_dir = os.path.join(self.state_path, "staged")
        path = os.path.join(staged_dir, f"{assignment['producer_id']}.{assignment['generation_id']}.json")
        state = {"status": "pending", "assignment": {key: assignment[key] for key in _ASSIGNMENT_KEYS}, "config": config_bytes.hex(), "calibration": calibration_bytes.hex()}
        with self._lock_for(path):
            prior = self._load_state(path)
            if prior and prior.get("status") == "verified" and prior.get("assignment") == state["assignment"] and bytes.fromhex(prior["config"]) == config_bytes and bytes.fromhex(prior["calibration"]) == calibration_bytes:
                return prior["response"]
            self._persist(path, state)
            result = self._request(provisioning_id, body.encode("utf-8"))
            if (tuple(result) != ("acknowledged", "generation_id", "label", "mode", "node_id", "producer_id", "protocol_version", "terrarium_id") or result["acknowledged"] is not True or result["mode"] != "staged-acknowledge" or result["protocol_version"] != "v2" or result["node_id"] != self.node_id or result["producer_id"] != assignment["producer_id"] or result["generation_id"] != assignment["generation_id"] or result["terrarium_id"] != assignment["terrarium_id"] or result["label"] != assignment["label"]):
                raise ProvisioningError("Staged provisioning acknowledgment invalid.")
            state.update(status="verified", response=result)
            self._persist(path, state)
            return result

    def _acknowledge_locked(self, provisioning_id, assignment, config_bytes, calibration_bytes):
        for key in _ASSIGNMENT_KEYS:
            if key not in assignment:
                raise ProvisioningError("Provisioning assignment incomplete.")
        # Identity is already validated by _state_file(), which acknowledge() calls to resolve this
        # assignment's lock before entering here, so re-checking it would be unreachable.
        if not _text(assignment["label"]) or not _text(assignment["terrarium_id"]):
            raise ProvisioningError("Provisioning assignment text invalid.")
        if hashlib.sha256(config_bytes).hexdigest() != assignment["config_revision_sha256"] or hashlib.sha256(calibration_bytes).hexdigest() != assignment["calibration_revision_sha256"]:
            raise ProvisioningError("Provisioning revision bytes do not match.")
        body = _object((key, "acknowledge" if key == "mode" else assignment[key]) for key in _ACK_KEYS)
        path = self._state_file(assignment)
        state = {"status": "pending", "assignment": {key: assignment[key] for key in _ASSIGNMENT_KEYS}, "config": config_bytes.hex(), "calibration": calibration_bytes.hex()}
        self._persist(path, state)
        result = self._request(provisioning_id, body.encode("utf-8"))
        if (not isinstance(result, dict) or tuple(result) != ("acknowledged", "generation_id", "label", "mode", "node_id", "producer_id", "protocol_version", "terrarium_id")
                or result["acknowledged"] is not True or result["generation_id"] != assignment["generation_id"]
                or result["label"] != assignment["label"] or result["mode"] != "acknowledge"
                or result["node_id"] != self.node_id or result["producer_id"] != assignment["producer_id"]
                or result["protocol_version"] != "v1" or result["terrarium_id"] != assignment["terrarium_id"]):
            raise ProvisioningError("Provisioning acknowledgment response invalid.")
        state["status"] = "verified"
        self._persist(path, state)
        return result

    def acknowledge(self, provisioning_id, assignment, config_bytes, calibration_bytes):
        path = self._state_file(assignment)
        with self._lock_for(path):
            return self._acknowledge_locked(provisioning_id, assignment, config_bytes, calibration_bytes)

    def is_provisioned(self, assignment, config_bytes, calibration_bytes):
        try:
            state = self._load_state(self._state_file(assignment))
            stored_config = bytes.fromhex(state["config"])
            stored_calibration = bytes.fromhex(state["calibration"])
            return (state["status"] == "verified" and state["assignment"] == {key: assignment[key] for key in _ASSIGNMENT_KEYS}
                    and stored_config == config_bytes and stored_calibration == calibration_bytes
                    and hashlib.sha256(stored_config).hexdigest() == assignment["config_revision_sha256"]
                    and hashlib.sha256(stored_calibration).hexdigest() == assignment["calibration_revision_sha256"])
        except (OSError, KeyError, TypeError, ValueError):
            return False

    def provisioned_assignments(self):
        """Return verified assignments with their retained exact revision bytes."""
        resolved = []
        try:
            filenames = self.fs.listdir(self.state_path)
        except OSError:
            return resolved
        for filename in filenames:
            if not filename.endswith(".json"):
                continue
            state = self._load_state(os.path.join(self.state_path, filename))
            try:
                assignment = state["assignment"]
                config_bytes = bytes.fromhex(state["config"])
                calibration_bytes = bytes.fromhex(state["calibration"])
            except (KeyError, TypeError, ValueError):
                continue
            if self.is_provisioned(assignment, config_bytes, calibration_bytes):
                resolved.append((assignment, config_bytes, calibration_bytes))
        return resolved

    def provisioned_assignment(self, terrarium, label):
        """Resolve exactly one verified assignment keyed by terrarium and label."""
        matches = [resolved for resolved in self.provisioned_assignments()
                   if resolved[0]["terrarium_id"] == terrarium and resolved[0]["label"] == label]
        return matches[0] if len(matches) == 1 else None

    def staged_assignments(self):
        resolved = []
        staged_dir = os.path.join(self.state_path, "staged")
        try:
            filenames = self.fs.listdir(staged_dir)
        except OSError:
            return resolved
        for filename in filenames:
            if not filename.endswith(".json") or filename == "activation-authorization.json":
                continue
            state = self._load_state(os.path.join(staged_dir, filename))
            try:
                assignment = _validate_assignment(state["assignment"])
                config = bytes.fromhex(state["config"])
                calibration = bytes.fromhex(state["calibration"])
            except (KeyError, TypeError, ValueError, ProvisioningError):
                continue
            if state.get("status") == "verified" and hashlib.sha256(config).hexdigest() == assignment["config_revision_sha256"] and hashlib.sha256(calibration).hexdigest() == assignment["calibration_revision_sha256"]:
                resolved.append((assignment, config, calibration))
        return sorted(resolved, key=lambda value: (value[0]["terrarium_id"], value[0]["label"]))

    def strict_provisioned_assignments(self, expected_scopes):
        """Fail closed instead of silently skipping a missing/corrupt active assignment file."""
        try:
            filenames = sorted(name for name in self.fs.listdir(self.state_path) if name.endswith(".json"))
        except OSError as error:
            raise ProvisioningError("Active provisioning state is unavailable.") from error
        resolved = self.provisioned_assignments()
        if len(resolved) != len(filenames):
            raise ProvisioningError("Active provisioning state contains an invalid assignment.")
        scopes = {(item[0]["terrarium_id"], item[0]["label"]) for item in resolved}
        if expected_scopes is not None and set(expected_scopes) != scopes:
            raise ProvisioningError("Active provisioning state is incomplete for the sensor map.")
        return resolved
