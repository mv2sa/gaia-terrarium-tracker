import builtins
import hashlib
import importlib
import json
import os
import subprocess
import sys
import threading
from unittest.mock import MagicMock
import pytest
from sensors.sensor_provisioning import ProvisioningError, SensorProvisioningClient
import sensors.sensor_provisioning as provisioning

def test_provisioning_supports_flat_pi_import_without_repo_pythonpath():
    sensors_dir = os.path.dirname(__file__)
    environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    result = subprocess.run([sys.executable, "-c", "import sensor_provisioning; import sensor_event_payload"], cwd=sensors_dir, env=environment, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr
    namespace = {"__name__": "sensor_provisioning_fallback", "__file__": os.path.join(sensors_dir, "sensor_provisioning.py")}
    with open(namespace["__file__"], encoding="utf-8") as source:
        original_import = builtins.__import__
        def reject_flat_import(name, *args, **kwargs):
            if name == "sensor_event_payload":
                raise ImportError("force package fallback")
            return original_import(name, *args, **kwargs)
        builtins.__import__ = reject_flat_import
        try:
            exec(compile(source.read(), namespace["__file__"], "exec"), namespace)
        finally:
            builtins.__import__ = original_import
    assert namespace["PROVISIONING_PATH"] == "/api/node/v1/provisioning"


def test_provisioning_package_import_falls_back_for_v3_module():
    sensors_dir = os.path.dirname(__file__)
    namespace = {"__name__": "sensors.sensor_provisioning_fallback", "__file__": os.path.join(sensors_dir, "sensor_provisioning.py"), "__package__": "sensors"}
    with open(namespace["__file__"], encoding="utf-8") as source:
        original_import = builtins.__import__
        def reject_flat_v3(name, *args, **kwargs):
            if name == "sensor_assignment_v3":
                raise ImportError("force package fallback")
            return original_import(name, *args, **kwargs)
        builtins.__import__ = reject_flat_v3
        try:
            exec(compile(source.read(), namespace["__file__"], "exec"), namespace)
        finally:
            builtins.__import__ = original_import
    assert namespace["fetch_request"]("node", False).startswith(b'{"mode":"config-transition-fetch"')

def test_provisioning_fetch_and_acknowledge_verify_server_signature_and_persist(tmp_path):
    secret = b"s" * 32
    assignment = {
        "calibration_revision_id": "cal-1", "calibration_revision_sha256": "a" * 64,
        "config_revision_id": "cfg-1", "config_revision_sha256": "b" * 64,
        "fence": 3, "generation_id": "gen-1", "label": 'warm "side" \\ café 😀',
        "producer_id": "prod-1", "terrarium_id": "terra-1",
    }
    config = b"config bytes"
    calibration = b"calibration bytes"
    assignment["config_revision_sha256"] = __import__("hashlib").sha256(config).hexdigest()
    assignment["calibration_revision_sha256"] = __import__("hashlib").sha256(calibration).hexdigest()

    def transport(_method, _url, headers, body, _timeout):
        assert headers["X-TT-Generation-Id"] == "provision"
        if body == b'{"mode":"fetch"}':
            response_body = ("{\"assignments\":[{" + ",".join(
                f"{json.dumps(key)}:{json.dumps(assignment[key], ensure_ascii=False, separators=(',', ':'))}"
                for key in ("calibration_revision_id", "calibration_revision_sha256", "config_revision_id", "config_revision_sha256", "fence", "generation_id", "label", "producer_id", "terrarium_id")
            ) + "}],\"mode\":\"fetch\",\"node_id\":\"node-1\",\"protocol_version\":\"v1\"}").encode()
        else:
            response_body = json.dumps({"acknowledged": True, "generation_id": "gen-1", "label": assignment["label"], "mode": "acknowledge", "node_id": "node-1", "producer_id": "prod-1", "protocol_version": "v1", "terrarium_id": "terra-1"}, ensure_ascii=False, separators=(",", ":")).encode()
        digest = __import__("hashlib").sha256(response_body).hexdigest()
        signer = "cred-1"
        base = f"protocol_version:v1\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:p1\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n"
        return type("Response", (), {"status": 200, "body": response_body, "headers": {"X-TT-Provisioning-Protocol-Version": "v1", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": signer, "X-TT-Provisioning-Signature": __import__("hmac").new(secret, base.encode(), __import__("hashlib").sha256).hexdigest()}})()

    client = SensorProvisioningClient("http://server", "cred-1", "node-1", secret, str(tmp_path / "state.json"), transport=transport, clock=lambda: 1700000000, nonce_factory=lambda: "a" * 64)
    assert client.fetch("p1")[0]["label"] == assignment["label"]
    assert client.acknowledge("p1", assignment, config, calibration)["acknowledged"] is True
    assert client.is_provisioned(assignment, config, calibration)
    assert not client.is_provisioned(assignment, b"changed", calibration)


def test_staged_provisioning_v2_isolated_state_and_authorization(tmp_path):
    secret = b"s" * 32
    active = {"calibration_revision_id": "cal-1", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg-1", "config_revision_sha256": "b" * 64, "fence": 1, "generation_id": "gen-1", "label": "temp", "producer_id": "prod-1", "terrarium_id": "terra-1"}
    staged = {**active, "calibration_revision_id": "cal-2", "config_revision_id": "cfg-2", "fence": 2, "generation_id": "gen-2"}
    config, calibration = b"config-2", b"cal-2"
    staged["config_revision_sha256"] = hashlib.sha256(config).hexdigest()
    staged["calibration_revision_sha256"] = hashlib.sha256(calibration).hexdigest()
    entry = {"terrarium_id": "terra-1", "label": "temp", "old_producer_id": "prod-1", "old_generation_id": "gen-1", "old_fence": 1, "old_config_revision_id": "cfg-1", "old_config_revision_sha256": active["config_revision_sha256"], "old_calibration_revision_id": "cal-1", "old_calibration_revision_sha256": active["calibration_revision_sha256"], "new_producer_id": "prod-1", "new_generation_id": "gen-2", "new_fence": 2, "new_config_revision_id": "cfg-2", "new_config_revision_sha256": staged["config_revision_sha256"], "new_calibration_revision_id": "cal-2", "new_calibration_revision_sha256": staged["calibration_revision_sha256"]}
    payload = {"contract_version": "bw07-staged-activation-v1", "activation_id": "act-1", "node_id": "node-1", "expires_at": 1700000900, "assignments": [entry]}
    artifact = json.dumps(payload, separators=(",", ":")) + "\n"
    artifact_hash = hashlib.sha256(artifact.encode()).hexdigest()
    base = provisioning._length_prefixed(b"bw07-staged-activation-v1", artifact_hash.encode())
    authorization = {"artifact": artifact, "artifact_sha256": artifact_hash, "signature": __import__("hmac").new(secret, base, hashlib.sha256).hexdigest(), "signing_credential_id": "cred-1"}
    calls = []
    def transport(_method, _url, _headers, body, _timeout):
        calls.append(body)
        if body == b'{"mode":"staged-fetch"}':
            response = {"activation_authorization": authorization if len(calls) > 1 else None, "active_assignments": [active], "mode": "staged-fetch", "node_id": "node-1", "protocol_version": "v2", "staged_assignments": [staged]}
        else:
            response = {"acknowledged": True, "generation_id": "gen-2", "label": "temp", "mode": "staged-acknowledge", "node_id": "node-1", "producer_id": "prod-1", "protocol_version": "v2", "terrarium_id": "terra-1"}
        body_bytes = json.dumps(response, separators=(",", ":")).encode(); digest = hashlib.sha256(body_bytes).hexdigest()
        signing = f"protocol_version:v2\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:p1\nsigning_credential_id:cred-1\nbody_sha256:{digest}\n".encode()
        return type("Response", (), {"status": 200, "body": body_bytes, "headers": {"X-TT-Provisioning-Protocol-Version": "v2", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": "cred-1", "X-TT-Provisioning-Signature": __import__("hmac").new(secret, signing, hashlib.sha256).hexdigest()}})()
    client = SensorProvisioningClient("http://server", "cred-1", "node-1", secret, str(tmp_path / "state"), transport=transport, clock=lambda: 1700000000, nonce_factory=lambda: "a" * 64)
    assert client.staged_fetch("p1")["activation_authorization"] is None
    assert client.staged_acknowledge("p1", staged, config, calibration)["acknowledged"]
    calls_after_ack = len(calls)
    assert client.staged_acknowledge("p1", staged, config, calibration)["acknowledged"]
    assert len(calls) == calls_after_ack
    assert client.staged_fetch("p1")["activation_authorization"] == authorization
    assert client.provisioned_assignments() == []
    assert (tmp_path / "state" / "staged" / "prod-1.gen-2.json").exists()
    assert (tmp_path / "state" / "staged" / "activation-authorization.json").exists()
    calls.clear()
    assert client.staged_fetch("p1")["activation_authorization"] is None
    assert not (tmp_path / "state" / "staged" / "activation-authorization.json").exists()


@pytest.mark.parametrize("change", [
    lambda value: None,
    lambda value: {**value, "artifact_sha256": "A" * 64},
    lambda value: {**value, "signature": "0" * 64},
    lambda value: {**value, "signing_credential_id": "other"},
])
def test_activation_authorization_rejects_invalid_envelopes(change):
    artifact = '{"contract_version":"bw07-staged-activation-v1","activation_id":"act","node_id":"node","expires_at":2,"assignments":[]}\n'
    digest = hashlib.sha256(artifact.encode()).hexdigest()
    valid = {"artifact": artifact, "artifact_sha256": digest, "signature": __import__("hmac").new(b"s" * 32, provisioning._length_prefixed(b"bw07-staged-activation-v1", digest.encode()), hashlib.sha256).hexdigest(), "signing_credential_id": "cred"}
    with pytest.raises(ProvisioningError):
        provisioning._verify_activation_authorization(change(valid), b"s" * 32, "cred")


@pytest.mark.parametrize("artifact", ["not-json\n", '{"contract_version":"wrong"}\n', '{"contract_version":"bw07-staged-activation-v1"}'])
def test_activation_authorization_rejects_invalid_payload_bytes(artifact):
    digest = hashlib.sha256(artifact.encode()).hexdigest(); secret = b"s" * 32
    envelope = {"artifact": artifact, "artifact_sha256": digest, "signature": __import__("hmac").new(secret, provisioning._length_prefixed(b"bw07-staged-activation-v1", digest.encode()), hashlib.sha256).hexdigest(), "signing_credential_id": "cred"}
    with pytest.raises(ProvisioningError):
        provisioning._verify_activation_authorization(envelope, secret, "cred")


def test_activation_authorization_rejects_hash_and_signature_mismatch():
    secret = b"s" * 32; artifact = "{}\n"; digest = hashlib.sha256(artifact.encode()).hexdigest()
    base = provisioning._length_prefixed(b"bw07-staged-activation-v1", digest.encode())
    valid = {"artifact": artifact, "artifact_sha256": digest, "signature": __import__("hmac").new(secret, base, hashlib.sha256).hexdigest(), "signing_credential_id": "cred"}
    with pytest.raises(ProvisioningError):
        provisioning._verify_activation_authorization({**valid, "artifact": "{ }\n"}, secret, "cred")
    with pytest.raises(ProvisioningError):
        provisioning._verify_activation_authorization({**valid, "signature": "0" * 64}, secret, "cred")


def test_staged_acknowledgment_validates_before_constructing_state_path(tmp_path):
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(tmp_path), transport=MagicMock())
    with pytest.raises(ProvisioningError):
        client.staged_acknowledge("p", {"producer_id": "../../bad"}, b"x", b"y")


def test_staged_fetch_rejects_duplicate_identity_and_boolean_authorization_fields(tmp_path):
    secret = b"s" * 32
    active = {"calibration_revision_id": "cal-1", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg-1", "config_revision_sha256": "b" * 64, "fence": 1, "generation_id": "same", "label": "temp", "producer_id": "prod", "terrarium_id": "terra"}
    staged = {**active, "fence": 2}
    def response(value):
        body = json.dumps(value, separators=(",", ":")).encode(); digest = hashlib.sha256(body).hexdigest(); base = f"protocol_version:v2\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:p\nsigning_credential_id:cred\nbody_sha256:{digest}\n".encode()
        return type("Response", (), {"status": 200, "body": body, "headers": {"X-TT-Provisioning-Protocol-Version": "v2", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": "cred", "X-TT-Provisioning-Signature": __import__("hmac").new(secret, base, hashlib.sha256).hexdigest()}})()
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path), nonce_factory=lambda: "a" * 64)
    client.transport = lambda *_: response({"activation_authorization": None, "active_assignments": [active], "mode": "staged-fetch", "node_id": "node", "protocol_version": "v2", "staged_assignments": [staged]})
    with pytest.raises(ProvisioningError):
        client.staged_fetch("p")


def test_response_protocol_must_match_body_mode(tmp_path):
    body = b'{"assignments":[],"mode":"fetch","node_id":"node","protocol_version":"v1"}'
    digest = hashlib.sha256(body).hexdigest(); secret = b"s" * 32
    base = f"protocol_version:v2\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:p\nsigning_credential_id:cred\nbody_sha256:{digest}\n".encode()
    response = type("Response", (), {"status": 200, "body": body, "headers": {"X-TT-Provisioning-Protocol-Version": "v2", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": "cred", "X-TT-Provisioning-Signature": __import__("hmac").new(secret, base, hashlib.sha256).hexdigest()}})()
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path), transport=lambda *_: response, nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError):
        client.fetch("p")


def test_staged_methods_reject_shape_fence_bytes_and_bad_ack(tmp_path):
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(tmp_path), transport=MagicMock())
    active = {"calibration_revision_id": "cal", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg", "config_revision_sha256": "b" * 64, "fence": 2, "generation_id": "g1", "label": "a", "producer_id": "p", "terrarium_id": "terra"}
    staged = {**active, "generation_id": "g2", "fence": 1}
    for result in [
        {},
        {"activation_authorization": None, "active_assignments": [active], "mode": "staged-fetch", "node_id": "node", "protocol_version": "v2", "staged_assignments": [staged]},
    ]:
        client._request = lambda *_args, value=result: value
        with pytest.raises(ProvisioningError):
            client.staged_fetch("p")
    with pytest.raises(ProvisioningError):
        client.staged_acknowledge("p", active, b"wrong", b"wrong")
    client._request = lambda *_: {"acknowledged": False}
    with pytest.raises(ProvisioningError):
        client.staged_acknowledge("p", {**active, "config_revision_sha256": hashlib.sha256(b"c").hexdigest(), "calibration_revision_sha256": hashlib.sha256(b"d").hexdigest()}, b"c", b"d")


def test_staged_fetch_rejects_authorization_binding_variants(tmp_path):
    secret = b"s" * 32
    active = {"calibration_revision_id": "cal-1", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg-1", "config_revision_sha256": "b" * 64, "fence": 1, "generation_id": "gen-1", "label": "temp", "producer_id": "prod-1", "terrarium_id": "terra-1"}
    staged = {**active, "calibration_revision_id": "cal-2", "config_revision_id": "cfg-2", "fence": 2, "generation_id": "gen-2"}
    entry = {"terrarium_id": "terra-1", "label": "temp", "old_producer_id": "prod-1", "old_generation_id": "gen-1", "old_fence": 1, "old_config_revision_id": "cfg-1", "old_config_revision_sha256": "b" * 64, "old_calibration_revision_id": "cal-1", "old_calibration_revision_sha256": "a" * 64, "new_producer_id": "prod-1", "new_generation_id": "gen-2", "new_fence": 2, "new_config_revision_id": "cfg-2", "new_config_revision_sha256": "b" * 64, "new_calibration_revision_id": "cal-2", "new_calibration_revision_sha256": "a" * 64}
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path), clock=lambda: 1)
    def envelope(payload):
        artifact = json.dumps(payload, separators=(",", ":")) + "\n"; digest = hashlib.sha256(artifact.encode()).hexdigest()
        return {"artifact": artifact, "artifact_sha256": digest, "signature": __import__("hmac").new(secret, provisioning._length_prefixed(b"bw07-staged-activation-v1", digest.encode()), hashlib.sha256).hexdigest(), "signing_credential_id": "cred"}
    base = {"contract_version": "bw07-staged-activation-v1", "activation_id": "act", "node_id": "node", "expires_at": 2, "assignments": [entry]}
    variants = [
        {**base, "node_id": "other"}, {**base, "activation_id": "bad id"}, {**base, "expires_at": True},
        {**base, "assignments": [{"bad": 1}]}, {**base, "assignments": [{**entry, "old_fence": True}]},
        {**base, "assignments": [{**entry, "new_generation_id": "wrong"}]},
    ]
    for payload in variants:
        client._request = lambda *_args, value=payload: {"activation_authorization": envelope(value), "active_assignments": [active], "mode": "staged-fetch", "node_id": "node", "protocol_version": "v2", "staged_assignments": [staged]}
        with pytest.raises(ProvisioningError):
            client.staged_fetch("p")


@pytest.mark.parametrize("bad_response", [
    {"headers": {}, "body": b"{}"},
    {"headers": {"X-TT-Provisioning-Body-SHA256": "0" * 64, "X-TT-Provisioning-Signing-Credential-Id": "active", "X-TT-Provisioning-Signature": "0" * 64}, "body": b"{}"},
    {"headers": {"X-TT-Provisioning-Body-SHA256": __import__("hashlib").sha256(b"{}").hexdigest(), "X-TT-Provisioning-Signing-Credential-Id": "other", "X-TT-Provisioning-Signature": "0" * 64}, "body": b"{}"},
])
def test_provisioning_rejects_bad_responses(tmp_path, bad_response):
    response = type("Response", (), {"status": 200, "body": bad_response["body"], "headers": bad_response["headers"]})()
    client = SensorProvisioningClient("http://server", "cred-1", "node-1", b"s" * 32, str(tmp_path / "state"), transport=lambda *_: response, nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError):
        client.fetch("p1")


def test_provisioning_rejects_surrogates_and_http_failures(tmp_path):
    client = SensorProvisioningClient("http://server", "cred-1", "node-1", b"s" * 32, str(tmp_path / "state"), transport=lambda *_: type("Response", (), {"status": 200, "body": b"not json", "headers": {}})(), nonce_factory=lambda: "a" * 64)
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg", "config_revision_sha256": "b" * 64, "fence": 1, "generation_id": "gen", "label": "\ud800", "mode": "acknowledge", "producer_id": "prod", "terrarium_id": "terra"}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", assignment, b"x", b"y")
    with pytest.raises(ProvisioningError):
        SensorProvisioningClient("http://server", "cred-1", "node-1", b"s" * 32, str(tmp_path / "state"), transport=lambda *_: (_ for _ in ()).throw(TimeoutError())) .fetch("p1")


def test_provisioning_validation_and_transport_error_branches(tmp_path):
    with pytest.raises(ProvisioningError):
        SensorProvisioningClient("http://server", "bad id", "node-1", b"s" * 32, str(tmp_path / "state"))
    client = SensorProvisioningClient("http://server", "cred-1", "node-1", b"s" * 32, str(tmp_path / "state"), transport=lambda *_: type("Response", (), {"status": 500, "body": b"{}", "headers": {}})(), nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError):
        client.fetch("p1")
    incomplete = {"calibration_revision_id": "cal"}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", {**incomplete, "producer_id": "prod", "generation_id": "gen"}, b"x", b"y")
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", {}, b"x", b"y")
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", {**{key: "x" for key in provisioning._ASSIGNMENT_KEYS}, "producer_id": "bad id", "generation_id": "gen"}, b"x", b"y")
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", {**{key: "x" for key in provisioning._ASSIGNMENT_KEYS}, "producer_id": "prod", "generation_id": "gen"}, b"x", b"y")
    invalid_identity = {**{key: "x" for key in provisioning._ASSIGNMENT_KEYS}, "producer_id": "prod", "generation_id": "bad id", "label": "label", "terrarium_id": "terra"}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", invalid_identity, b"x", b"y")
    invalid_generation = {**invalid_identity, "generation_id": "bad id", "config_revision_sha256": __import__("hashlib").sha256(b"x").hexdigest(), "calibration_revision_sha256": __import__("hashlib").sha256(b"y").hexdigest()}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", invalid_generation, b"x", b"y")
    complete_bad_generation = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"y").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"x").hexdigest(), "fence": 1, "generation_id": "bad id", "label": "label", "mode": "acknowledge", "producer_id": "prod", "terrarium_id": "terra"}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", complete_bad_generation, b"x", b"y")
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", {**complete_bad_generation, "producer_id": "bad id", "generation_id": "gen"}, b"x", b"y")
    base = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"x").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"y").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "mode": "acknowledge", "producer_id": "prod", "terrarium_id": "terra"}
    for changed in ({"producer_id": "bad id"}, {"generation_id": "bad id"}, {"label": ""}, {"terrarium_id": "\udfff"}, {"config_revision_sha256": "0" * 64}):
        with pytest.raises(ProvisioningError):
            client.acknowledge("p1", {**base, **changed}, b"x", b"y")
    assert not client.is_provisioned(base, b"x", b"y")
    assert not client.is_provisioned({**base, "producer_id": "../bad"}, b"x", b"y")
    (tmp_path / "state").write_text("not json", encoding="utf-8")
    assert not client.is_provisioned(base, b"x", b"y")


def test_provisioning_rejects_invalid_success_shapes(tmp_path):
    digest = __import__("hashlib").sha256(b"{}").hexdigest()
    secret = b"s" * 32
    def response(body):
        signer = "cred-1"
        base = f"protocol_version:v1\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:p1\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n"
        return type("Response", (), {"status": 200, "body": body, "headers": {"X-TT-Provisioning-Protocol-Version": "v1", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": signer, "X-TT-Provisioning-Signature": __import__("hmac").new(secret, base.encode(), __import__("hashlib").sha256).hexdigest()}})()
    client = SensorProvisioningClient("http://server", "cred-1", "node-1", secret, str(tmp_path / "state"), transport=lambda *_: response(b"{}"), nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError):
        client.fetch("p1")
    client.transport = lambda *_: response(b'{"acknowledged":false,"mode":"fetch"}')
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"x").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"y").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra"}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", assignment, b"y", b"x")


def _signed_provisioning_response(secret, body, provisioning_id="p1", signer="cred", *, readable=False):
    body_bytes = body if isinstance(body, bytes) else body.encode("utf-8")
    digest = __import__("hashlib").sha256(body_bytes).hexdigest()
    base = f"protocol_version:v1\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:{provisioning_id}\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n"
    values = {"status": 200, "headers": {"X-TT-Provisioning-Protocol-Version": "v1", "X-TT-Provisioning-Body-SHA256": digest, "X-TT-Provisioning-Signing-Credential-Id": signer, "X-TT-Provisioning-Signature": __import__("hmac").new(secret, base.encode(), __import__("hashlib").sha256).hexdigest()}}
    if readable:
        values["read"] = lambda self, limit: body_bytes[:limit]
    else:
        values["body"] = body
    return type("Response", (), values)()


def test_provisioning_covers_response_decoding_and_http_error_classes(tmp_path):
    secret = b"s" * 32
    for body in (b"\xff", b"not-json"):
        client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *_, body=body: _signed_provisioning_response(secret, body, readable=True), nonce_factory=lambda: "a" * 64)
        with pytest.raises(ProvisioningError, match="JSON invalid"):
            client.fetch("p1")
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *_: (_ for _ in ()).throw(__import__("urllib.error").error.HTTPError("url", 503, "busy", {}, None)), nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError, match="503"):
        client.fetch("p1")


def test_provisioning_fetch_rejects_assignment_shapes_and_limits(tmp_path):
    secret = b"s" * 32
    valid = {"calibration_revision_id": "cal", "calibration_revision_sha256": "a" * 64, "config_revision_id": "cfg", "config_revision_sha256": "b" * 64, "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra"}
    cases = [[None], [{**valid, "fence": True}], [{**valid, "generation_id": "bad id"}], [{**valid, "producer_id": "bad id"}], [{**valid, "label": ""}], [{**valid, "terrarium_id": ""}], [{**valid, "fence": 0}], [{**valid, "config_revision_sha256": 2}], [{**valid, "calibration_revision_sha256": 2}], [{**valid, "config_revision_sha256": "a"}], [{**valid, "calibration_revision_sha256": "b"}]]
    cases.append([valid] * 17)
    for assignments in cases:
        body = json.dumps({"assignments": assignments, "mode": "fetch", "node_id": "node", "protocol_version": "v1"}, separators=(",", ":"))
        client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *_, body=body: _signed_provisioning_response(secret, body), nonce_factory=lambda: "a" * 64)
        with pytest.raises(ProvisioningError):
            client.fetch("p1")


def test_provisioning_remaining_validation_and_default_transport_branches(tmp_path, monkeypatch):
    secret = b"s" * 32
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"cal").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"cfg").hexdigest(), "fence": 1, "generation_id": "gen", "label": "😀", "producer_id": "prod", "terrarium_id": "terra"}
    ack = json.dumps({"acknowledged": True, "generation_id": "gen", "label": assignment["label"], "mode": "acknowledge", "node_id": "node", "producer_id": "prod", "protocol_version": "v1", "terrarium_id": "terra"}, ensure_ascii=False, separators=(",", ":"))
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *_: _signed_provisioning_response(secret, ack), nonce_factory=lambda: "a" * 64)
    assert client.acknowledge("p1", assignment, b"cfg", b"cal")["acknowledged"]
    for changed in ({"terrarium_id": "\ud800"}, {"label": "\ud83d\ude00", "terrarium_id": "\ud83d\ude00"}, {"fence": True}, {"fence": 1.5}):
        with pytest.raises(ProvisioningError):
            client.acknowledge("p1", {**assignment, **changed}, b"cfg", b"cal")
    request_seen = []
    monkeypatch.setattr(provisioning, "urlopen", lambda request, timeout: request_seen.append((request, timeout)) or object())
    response = SensorProvisioningClient._transport("POST", "http://server", {}, b"{}", 3)
    assert response is not None and request_seen[0][1] == 3
    assert request_seen[0][0].get_header("Content-type") == "application/json"


def test_provisioning_response_frozen_guards_and_active_signer_binding(tmp_path):
    request_secret, active_secret = b"r" * 32, b"a" * 32
    canonical = '{"assignments":[],"mode":"fetch","node_id":"node","protocol_version":"v1"}'
    def client_for(response, **kwargs):
        return SensorProvisioningClient("http://server", "request", "node", request_secret, str(tmp_path / "state"), transport=lambda *_: response, nonce_factory=lambda: "a" * 64, active_signer_id="active", active_signer_secret=active_secret, **kwargs)
    oversized = _signed_provisioning_response(active_secret, b"x" * (64 * 1024 + 1), signer="active")
    with pytest.raises(ProvisioningError, match="too large"):
        client_for(oversized).fetch("p1")
    missing_version = _signed_provisioning_response(active_secret, canonical, signer="active")
    del missing_version.headers["X-TT-Provisioning-Protocol-Version"]
    with pytest.raises(ProvisioningError, match="protocol"):
        client_for(missing_version).fetch("p1")
    arbitrary_signer = _signed_provisioning_response(active_secret, canonical, signer="arbitrary")
    with pytest.raises(ProvisioningError, match="signer"):
        client_for(arbitrary_signer).fetch("p1")
    bad_signature = _signed_provisioning_response(active_secret, canonical, signer="active")
    bad_signature.headers["X-TT-Provisioning-Signature"] = "0" * 64
    with pytest.raises(ProvisioningError, match="signature"):
        client_for(bad_signature).fetch("p1")
    padded = _signed_provisioning_response(active_secret, canonical + " ", signer="active")
    with pytest.raises(ProvisioningError, match="JSON invalid"):
        client_for(padded).fetch("p1")
    scalar = _signed_provisioning_response(active_secret, "null", signer="active")
    with pytest.raises(ProvisioningError, match="JSON invalid"):
        client_for(scalar).fetch("p1")
    wrong_node = _signed_provisioning_response(active_secret, '{"assignments":[],"mode":"fetch","node_id":"other","protocol_version":"v1"}', signer="active")
    with pytest.raises(ProvisioningError, match="fetch response"):
        client_for(wrong_node).fetch("p1")


def test_provisioning_ack_persists_pending_before_send_and_verified_after(tmp_path):
    secret = b"s" * 32
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"cal").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"cfg").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra"}
    ack = '{"acknowledged":true,"generation_id":"gen","label":"label","mode":"acknowledge","node_id":"node","producer_id":"prod","protocol_version":"v1","terrarium_id":"terra"}'
    sent = []
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *_: sent.append(True) or _signed_provisioning_response(secret, ack), nonce_factory=lambda: "a" * 64)
    client._persist = MagicMock(side_effect=OSError("disk full"))
    with pytest.raises(OSError):
        client.acknowledge("p1", assignment, b"cfg", b"cal")
    assert sent == []
    states = []
    client._persist = MagicMock(side_effect=lambda path, state: states.append(dict(state)) if len(states) == 0 else (_ for _ in ()).throw(OSError("rename failed")))
    with pytest.raises(OSError):
        client.acknowledge("p1", assignment, b"cfg", b"cal")
    assert sent == [True]
    assert states[0]["status"] == "pending"


def test_provisioning_ack_rejects_non_machine_identity_before_touching_state(tmp_path):
    # The acknowledge path validates identity itself rather than relying on the state-file helper,
    # so a hostile producer/generation id is refused before any durable state is written.
    secret = b"s" * 32
    state_dir = tmp_path / "state"
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"cal").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"cfg").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "bad id", "terrarium_id": "terra"}

    def transport(*_args):
        raise AssertionError("transport must not be reached for an invalid identity")

    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(state_dir), transport=transport, nonce_factory=lambda: "a" * 64)
    with pytest.raises(ProvisioningError):
        client.acknowledge("prov-1", assignment, b"cfg", b"cal")
    assert not state_dir.exists() or list(state_dir.iterdir()) == []


def test_provisioning_ack_transport_observes_durable_pending_state(tmp_path):
    secret = b"s" * 32
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"cal").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"cfg").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra"}
    ack = '{"acknowledged":true,"generation_id":"gen","label":"label","mode":"acknowledge","node_id":"node","producer_id":"prod","protocol_version":"v1","terrarium_id":"terra"}'
    state_dir = tmp_path / "state"
    observed = []
    def transport(*_args):
        observed.append(json.loads((state_dir / "prod.gen.json").read_text(encoding="utf-8")))
        return _signed_provisioning_response(secret, ack)
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(state_dir), transport=transport, nonce_factory=lambda: "a" * 64)
    client.acknowledge("p1", assignment, b"cfg", b"cal")
    assert observed[0]["status"] == "pending"


def test_provisioning_gate_rehashes_retained_state_bytes(tmp_path):
    assignment = {"calibration_revision_id": "cal", "calibration_revision_sha256": __import__("hashlib").sha256(b"cal").hexdigest(), "config_revision_id": "cfg", "config_revision_sha256": __import__("hashlib").sha256(b"cfg").hexdigest(), "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra"}
    state = {"status": "verified", "assignment": assignment, "config": b"corrupt".hex(), "calibration": b"cal".hex()}
    state_path = tmp_path / "state"
    state_path.mkdir()
    (state_path / "prod.gen.json").write_text(json.dumps(state), encoding="utf-8")
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(state_path))
    assert not client.is_provisioned(assignment, b"corrupt", b"cal")
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(tmp_path / "state"))
    invalid = {**assignment, "generation_id": "bad id", "config_revision_sha256": __import__("hashlib").sha256(b"corrupt").hexdigest()}
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", invalid, b"corrupt", b"cal")


def test_provisioned_assignment_public_lookup_is_exact_and_fail_closed(tmp_path):
    config, calibration = b"cfg", b"cal"
    assignment = {
        "calibration_revision_id": "cal", "calibration_revision_sha256": hashlib.sha256(calibration).hexdigest(),
        "config_revision_id": "cfg", "config_revision_sha256": hashlib.sha256(config).hexdigest(),
        "fence": 1, "generation_id": "gen", "label": "Upper Perch", "producer_id": "prod",
        "terrarium_id": "arbitrary-terrarium",
    }
    state_path = tmp_path / "state"
    state_path.mkdir()
    state = {"status": "verified", "assignment": assignment, "config": config.hex(),
             "calibration": calibration.hex()}
    (state_path / "prod.gen.json").write_text(json.dumps(state), encoding="utf-8")
    (state_path / "ignored.txt").write_text("not state", encoding="utf-8")
    (state_path / "broken.json").write_text("{}", encoding="utf-8")
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(state_path))

    assert client.provisioned_assignments() == [(assignment, config, calibration)]
    assert client.provisioned_assignment("arbitrary-terrarium", "Upper Perch") == (
        assignment, config, calibration)
    assert client.provisioned_assignment("unknown", "Upper Perch") is None
    assert client.provisioned_assignment("arbitrary-terrarium", "unknown") is None


def test_provisioned_assignments_handles_absent_and_ambiguous_state(tmp_path):
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32,
                                      str(tmp_path / "missing"))
    assert client.provisioned_assignments() == []

    state_path = tmp_path / "state"
    state_path.mkdir()
    client.state_path = str(state_path)
    config, calibration = b"cfg", b"cal"
    for producer, generation in (("prod-a", "gen-a"), ("prod-b", "gen-b")):
        assignment = {
            "calibration_revision_id": "cal", "calibration_revision_sha256": hashlib.sha256(calibration).hexdigest(),
            "config_revision_id": "cfg", "config_revision_sha256": hashlib.sha256(config).hexdigest(),
            "fence": 1, "generation_id": generation, "label": "same", "producer_id": producer,
            "terrarium_id": "terra",
        }
        state = {"status": "verified", "assignment": assignment, "config": config.hex(),
                 "calibration": calibration.hex()}
        (state_path / f"{producer}.{generation}.json").write_text(json.dumps(state), encoding="utf-8")
    assert client.provisioned_assignment("terra", "same") is None


def test_provisioned_assignment_skips_unverified_state(tmp_path):
    state_path = tmp_path / "state"
    state_path.mkdir()
    config, calibration = b"cfg", b"cal"
    assignment = {
        "calibration_revision_id": "cal", "calibration_revision_sha256": hashlib.sha256(calibration).hexdigest(),
        "config_revision_id": "cfg", "config_revision_sha256": hashlib.sha256(config).hexdigest(),
        "fence": 1, "generation_id": "gen", "label": "label", "producer_id": "prod", "terrarium_id": "terra",
    }
    (state_path / "pending.json").write_text(json.dumps({"status": "pending", "assignment": assignment,
        "config": config.hex(), "calibration": calibration.hex()}), encoding="utf-8")
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(state_path))
    assert client.provisioned_assignments() == []


def test_provisioning_keeps_multiple_assignment_states_and_failed_ack(tmp_path):
    secret = b"s" * 32
    def assignment(producer, generation, config, calibration):
        return {"calibration_revision_id": "cal-" + producer, "calibration_revision_sha256": __import__("hashlib").sha256(calibration).hexdigest(), "config_revision_id": "cfg-" + producer, "config_revision_sha256": __import__("hashlib").sha256(config).hexdigest(), "fence": 1, "generation_id": generation, "label": "label-" + producer, "producer_id": producer, "terrarium_id": "terra"}
    a, b = assignment("a", "ga", b"ca", b"aa"), assignment("b", "gb", b"cb", b"ab")
    ack_a = '{"acknowledged":true,"generation_id":"ga","label":"label-a","mode":"acknowledge","node_id":"node","producer_id":"a","protocol_version":"v1","terrarium_id":"terra"}'
    ack_b = '{"acknowledged":true,"generation_id":"gb","label":"label-b","mode":"acknowledge","node_id":"node","producer_id":"b","protocol_version":"v1","terrarium_id":"terra"}'
    response = {"body": ack_a}
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=lambda *args: _signed_provisioning_response(secret, response["body"]), nonce_factory=lambda: "a" * 64)
    client.acknowledge("p1", a, b"ca", b"aa")
    client.transport = lambda *args: _signed_provisioning_response(secret, ack_b)
    client.acknowledge("p1", b, b"cb", b"ab")
    assert client.is_provisioned(a, b"ca", b"aa") and client.is_provisioned(b, b"cb", b"ab")
    client.transport = lambda *args: (_ for _ in ()).throw(TimeoutError())
    with pytest.raises(ProvisioningError):
        client.acknowledge("p1", assignment("b", "gb", b"new", b"ab"), b"new", b"ab")
    assert client.is_provisioned(a, b"ca", b"aa")


def test_provisioning_interleaved_acknowledgments_do_not_clobber(tmp_path):
    secret = b"s" * 32
    def assignment(producer, generation, config, calibration):
        return {"calibration_revision_id": "cal-" + producer, "calibration_revision_sha256": __import__("hashlib").sha256(calibration).hexdigest(), "config_revision_id": "cfg-" + producer, "config_revision_sha256": __import__("hashlib").sha256(config).hexdigest(), "fence": 1, "generation_id": generation, "label": "label-" + producer, "producer_id": producer, "terrarium_id": "terra"}
    a, b = assignment("a", "ga", b"ca", b"aa"), assignment("b", "gb", b"cb", b"ab")
    responses = {
        "p-a": '{"acknowledged":true,"generation_id":"ga","label":"label-a","mode":"acknowledge","node_id":"node","producer_id":"a","protocol_version":"v1","terrarium_id":"terra"}',
        "p-b": '{"acknowledged":true,"generation_id":"gb","label":"label-b","mode":"acknowledge","node_id":"node","producer_id":"b","protocol_version":"v1","terrarium_id":"terra"}',
    }
    a_sent = threading.Event(); release_a = threading.Event()
    def transport(_method, _url, headers, _body, _timeout):
        provisioning_id = headers["X-TT-Batch-Id"]
        if provisioning_id == "p-a":
            a_sent.set(); release_a.wait(timeout=15)
        return _signed_provisioning_response(secret, responses[provisioning_id], provisioning_id=provisioning_id)
    client = SensorProvisioningClient("http://server", "cred", "node", secret, str(tmp_path / "state"), transport=transport, nonce_factory=lambda: "a" * 64)
    first = threading.Thread(target=client.acknowledge, args=("p-a", a, b"ca", b"aa"))
    first.start(); assert a_sent.wait(timeout=15)
    client.acknowledge("p-b", b, b"cb", b"ab")
    release_a.set(); first.join(timeout=15)
    assert not first.is_alive()
    assert client.is_provisioned(a, b"ca", b"aa") and client.is_provisioned(b, b"cb", b"ab")


def test_provisioning_assignment_state_names_are_injective_and_temp_names_unique(tmp_path):
    client = SensorProvisioningClient("http://server", "cred", "node", b"s" * 32, str(tmp_path / "state"))
    first = {"producer_id": "a-", "generation_id": "b"}
    second = {"producer_id": "a", "generation_id": "-b"}
    assert client._state_file(first) != client._state_file(second)
    assert client._state_file(first).endswith("a-.b.json")
    paths = []
    client.fs.makedirs(str(tmp_path / "state"), exist_ok=True)
    class FileSystem:
        makedirs = staticmethod(os.makedirs)
        fdopen = staticmethod(os.fdopen)
        fsync = staticmethod(os.fsync)
        replace = staticmethod(os.replace)
        close = staticmethod(os.close)
        def open(self, path, *args):
            paths.append(path)
            return os.open(path, *args)
    client.fs = FileSystem()
    client._persist(client._state_file(first), {"status": "pending"})
    client._persist(client._state_file(first), {"status": "verified"})
    assert len({path for path in paths if path.endswith(".tmp")}) == 2
