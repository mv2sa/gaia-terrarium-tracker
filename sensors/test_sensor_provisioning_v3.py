import hashlib
import hmac
import json
from urllib.error import HTTPError

import pytest

from sensors import sensor_assignment_v3 as v3
from sensors.sensor_provisioning import (PROVISIONING_PATH, PROVISIONING_RESPONSE_LIMIT,
                                         V3_ACK_RESPONSE_LIMIT, ProvisioningError,
                                         SensorProvisioningClient)


UUID = "01234567-89ab-4cde-8123-456789abcdef"
HEX = "a" * 64
SECRET = b"s" * 32
PINNED = b"p" * 32


class Response:
    status = 200

    def __init__(self, body, headers):
        self.body = body
        self.headers = headers


def outer(body, provisioning_id="p", signer="active", secret=SECRET, protocol="v1"):
    digest = hashlib.sha256(body).hexdigest()
    base = f"protocol_version:{protocol}\nmethod:POST\npath:{PROVISIONING_PATH}\nprovisioning_id:{provisioning_id}\nsigning_credential_id:{signer}\nbody_sha256:{digest}\n".encode()
    return Response(body, {
        "X-TT-Provisioning-Protocol-Version": protocol,
        "X-TT-Provisioning-Body-SHA256": digest,
        "X-TT-Provisioning-Signing-Credential-Id": signer,
        "X-TT-Provisioning-Signature": hmac.new(secret, base, hashlib.sha256).hexdigest(),
    })


def client(tmp_path, transport, **overrides):
    return SensorProvisioningClient(
        "http://server", "active", "node", SECRET, str(tmp_path / "state"),
        transport=transport, clock=lambda: 1700000000, nonce_factory=lambda: "b" * 64,
        active_signer_id="active", active_signer_secret=SECRET,
        keyring={"active": SECRET, "pinned": PINNED}, **overrides,
    )


def operation():
    set_hash = v3.sha256(v3.operation_set("save", [], [], [], []))
    return {
        "operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX,
        "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2,
        "retained": [], "replaced": [], "added": [], "removed": [], "operation_set_sha256": set_hash,
    }


def test_fetch_v3_uses_unchanged_outer_v1_and_verifies_pinned_inner(tmp_path):
    calls = []
    op = operation(); op_hash = v3.sha256(v3.bytes_for(op))
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": op, "operation_sha256": op_hash, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", op_hash)}
    body = v3.bytes_for(value)
    def transport(method, url, headers, request_body, timeout):
        calls.append((method, url, headers, request_body, timeout))
        return outer(body)
    result = client(tmp_path, transport).config_transition_fetch("p", True)
    assert result == value
    method, url, headers, request_body, timeout = calls[0]
    assert (method, url, timeout) == ("POST", "http://server" + PROVISIONING_PATH, 30)
    assert headers["X-TT-Protocol-Version"] == "v1" and headers["X-TT-Generation-Id"] == "provision" and headers["X-TT-Fence"] == "0"
    assert request_body == v3.fetch_request("node", True)


def test_fetch_legacy_wrapper_returns_dict_and_evidence_preserves_exact_bytes(tmp_path):
    op_hash = v3.sha256(b"null")
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": None,
             "operation_sha256": op_hash, "signing_credential_id": "pinned",
             "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", op_hash)}
    body = v3.bytes_for(value)
    response = outer(body, signer="active", secret=SECRET)
    c = client(tmp_path, lambda *_: response)
    assert c.config_transition_fetch("p", False) == value
    evidence = c.config_transition_fetch_with_evidence("p", False)
    assert evidence.response_bytes == body
    assert evidence.outer_signature == response.headers["X-TT-Provisioning-Signature"].encode("ascii")
    assert evidence.signer == "active"


def test_fetch_semantic_failure_does_not_escape_as_evidence(tmp_path):
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": None,
             "operation_sha256": "0" * 64, "signing_credential_id": "pinned", "signature": "0" * 64}
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for(value))).config_transition_fetch_with_evidence("p", False)


def test_fetch_rejects_pinned_outer_signer_even_when_inner_is_pinned(tmp_path):
    op_hash = v3.sha256(b"null")
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": None,
             "operation_sha256": op_hash, "signing_credential_id": "pinned",
             "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", op_hash)}
    body = v3.bytes_for(value)
    response = outer(body, signer="pinned", secret=PINNED)
    c = client(tmp_path, lambda *_: response)
    with pytest.raises(ProvisioningError):
        c.config_transition_fetch("p", False)


def test_fetch_null_rotation_and_invalid_outer_or_inner(tmp_path):
    op_hash = v3.sha256(b"null")
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": None, "operation_sha256": op_hash, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", op_hash)}
    body = v3.bytes_for(value)
    assert client(tmp_path, lambda *_: outer(body)).config_transition_fetch("p", False)["operation"] is None
    bad = [{**value, "operation_sha256": "0" * 64}, {**value, "signature": "0" * 64}, {**value, "signing_credential_id": "unknown"}]
    for item in bad:
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, item=item: outer(v3.bytes_for(item))).config_transition_fetch("p", False)
    for response in [outer(body, protocol="v3"), outer(body, signer="other"), outer(body)]:
        if response is not None:
            response.headers["X-TT-Provisioning-Signature"] = "0" * 64
            with pytest.raises(ProvisioningError):
                client(tmp_path, lambda *_, response=response: response).config_transition_fetch("p", False)


def artifact(payload, domain, signer="pinned", secret=PINNED):
    raw = v3.bytes_for(payload, lf=True); digest = v3.sha256(raw)
    return {"artifact": raw.decode(), "sha256": digest, "signing_credential_id": signer, "signature": v3.inner_signature(secret, domain, UUID, signer, digest)}


def test_ack_response_verifies_exact_artifacts_and_binding(tmp_path):
    op = operation()
    set_hash = op["operation_set_sha256"]
    authorization = artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "save", "request_sha256": HEX, "operation_set_sha256": set_hash, "old_set": [], "new_set": [], "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1")
    grant = artifact({"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "node", "authorization_sha256": authorization["sha256"], "operation_set_sha256": set_hash, "old_set": [], "new_set": [], "granted_at_ms": 3, "expires_at": v3.MAX_SAFE}, "bw07-config-fence-grant-v1")
    value = {"mode": "config-transition-ack", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "operation_set_sha256": set_hash, "authorization": authorization, "grant": grant}
    assert client(tmp_path, lambda *_: outer(v3.bytes_for(value))).config_transition_ack("p", op, []) == value
    mutations = [
        {**value, "node_id": "other"},
        {**value, "authorization": {**authorization, "sha256": "0" * 64}},
        {**value, "authorization": {**authorization, "signature": "0" * 64}},
        {**value, "grant": {**grant, "signing_credential_id": "unknown"}},
        {**value, "grant": artifact(json.loads(grant["artifact"]), "bw07-config-fence-grant-v1", signer="active", secret=SECRET)},
        {**value, "authorization": {**authorization, "artifact": authorization["artifact"].replace('"expires_at":9007199254740991', '"expires_at":1')}},
        {**value, "authorization": artifact({**json.loads(authorization["artifact"]), "intent": "start_fresh"}, "bw07-config-activation-v1")},
        {**value, "grant": artifact({**json.loads(grant["artifact"]), "authorization_sha256": "0" * 64}, "bw07-config-fence-grant-v1")},
    ]
    for bad in mutations:
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, bad=bad: outer(v3.bytes_for(bad))).config_transition_ack("p", op, [])


def test_ack_response_accepts_reachable_near_cap_eight_scope_payload(tmp_path):
    pointers = []
    calibration = '{"temp_offset_c":0,"humidity_offset_pct":0}'
    for channel in range(8):
        # This shape deliberately approaches every 16 KiB intermediate cap while
        # remaining reachable by Node: 63-character ids and twelve four-byte labels.
        terrarium_id = f"t{channel}" + "x" * 61
        label = "🦎" * 12
        config = json.dumps({"channel": channel, "terrarium": terrarium_id, "label": label}, ensure_ascii=False, separators=(",", ":"))
        pointers.append({
            "terrarium_id": terrarium_id, "label": label,
            "producer_id": f"p{channel}" + "x" * 61,
            "generation_id": f"g{channel}" + "x" * 61,
            "fence": 100,
            "config_revision": {"id": f"c{channel}" + "x" * 61, "sha256": v3.sha256(config.encode()), "payload": config},
            "calibration_revision": {"id": f"a{channel}" + "x" * 61, "sha256": v3.sha256(calibration.encode()), "payload": calibration},
        })
    new_pointer = {**pointers[0], "generation_id": "z" * 63, "fence": 101}
    retained = [{"terrarium_id": item["terrarium_id"], "label": item["label"], "old": item, "new": item} for item in pointers[1:]]
    replaced = [{"terrarium_id": pointers[0]["terrarium_id"], "label": pointers[0]["label"], "old": pointers[0], "new": new_pointer}]
    operation_set = v3.operation_set("start_fresh", retained, replaced, [], [])
    set_hash = v3.sha256(operation_set)
    op = {**operation(), "intent": "start_fresh", "retained": retained, "replaced": replaced, "operation_set_sha256": set_hash}
    op = {**op, "node_id": "n" * 63}
    desired = v3.bytes_for({"node_id": "n" * 63, "probes": [new_pointer, *pointers[1:]]})
    operation_bytes = v3.bytes_for(op)
    fetch_body = v3.bytes_for({"mode": "config-transition-fetch", "protocol_version": "v3", "operation": op, "operation_sha256": v3.sha256(operation_bytes), "signing_credential_id": "s" * 63, "signature": "b" * 64})
    signer = "s" * 63
    new_set = [new_pointer, *pointers[1:]]
    authorization = artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "n" * 63, "intent": "start_fresh", "request_sha256": HEX, "operation_set_sha256": set_hash, "old_set": pointers, "new_set": new_set, "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1", signer=signer)
    grant = artifact({"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "n" * 63, "authorization_sha256": authorization["sha256"], "operation_set_sha256": set_hash, "old_set": pointers, "new_set": new_set, "granted_at_ms": 1, "expires_at": v3.MAX_SAFE}, "bw07-config-fence-grant-v1", signer=signer)
    value = {"mode": "config-transition-ack", "protocol_version": "v3", "node_id": "n" * 63, "operation_id": UUID, "operation_set_sha256": set_hash, "authorization": authorization, "grant": grant}
    body = v3.bytes_for(value)
    assert len(desired) == 7192
    assert len(operation_set) == 15514
    assert len(fetch_body) == 16343
    assert len(authorization["artifact"].encode()) == 14638
    assert len(grant["artifact"].encode()) == 14640
    assert all(size <= 16384 for size in (len(desired), len(operation_set), len(fetch_body), len(authorization["artifact"].encode()), len(grant["artifact"].encode())))
    assert len(body) == 32528
    assert len(body) < V3_ACK_RESPONSE_LIMIT
    c = SensorProvisioningClient("http://server", "active", "n" * 63, SECRET, str(tmp_path / "state"), transport=lambda *_: outer(body), clock=lambda: 1700000000, nonce_factory=lambda: "b" * 64, active_signer_id="active", active_signer_secret=SECRET, keyring={"active": SECRET, signer: PINNED})
    assert c.config_transition_ack("p", op, [new_pointer]) == value


def test_ack_response_rejects_65537_transport_bytes(tmp_path):
    oversized = Response(b"x" * (V3_ACK_RESPONSE_LIMIT + 1), {})
    with pytest.raises(ProvisioningError, match="too large"):
        client(tmp_path, lambda *_: oversized).config_transition_ack("p", operation(), [])


def test_fetch_and_ack_reject_semantically_invalid_operation_and_sets(tmp_path):
    bad_operation = {**operation(), "created_at": -1}
    digest = v3.sha256(v3.bytes_for(bad_operation))
    response = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": bad_operation, "operation_sha256": digest, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", digest)}
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for(response))).config_transition_fetch("p", False)
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for({"mode": "wrong"}))).config_transition_fetch("p", False)
    other = {**operation(), "node_id": "other"}; digest = v3.sha256(v3.bytes_for(other))
    response = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": other, "operation_sha256": digest, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", digest)}
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for(response))).config_transition_fetch("p", False)


def test_receipt_response_and_transport_signer_rules(tmp_path):
    receipt = v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [], 4)
    digest = v3.sha256(receipt)
    value = {"mode": "config-transition-receipt", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "receipt_sha256": digest, "committed": True, "state": "committed"}
    c = client(tmp_path, lambda *_: outer(v3.bytes_for(value)))
    assert c.config_transition_receipt("p", UUID, receipt)["committed"] is True
    with pytest.raises(ProvisioningError):
        c.config_transition_receipt("p", UUID, receipt, signer_id="pinned", signer_secret=PINNED)
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for({**value, "node_id": "other"}))).config_transition_receipt("p", UUID, receipt)


def test_v3_transport_status_timeout_size_and_noncanonical_response(tmp_path):
    def http(*_):
        raise HTTPError("url", 503, "bad", {}, None)
    with pytest.raises(ProvisioningError): client(tmp_path, http).config_transition_fetch("p", False)
    with pytest.raises(ProvisioningError): client(tmp_path, lambda *_: (_ for _ in ()).throw(TimeoutError())).config_transition_fetch("p", False)
    with pytest.raises(ProvisioningError): client(tmp_path, lambda *_: Response(b"x" * 16385, {})).config_transition_fetch("p", False)
    assert V3_ACK_RESPONSE_LIMIT == 65536
    assert PROVISIONING_RESPONSE_LIMIT == 64 * 1024
    bad = b'{ "mode":"config-transition-fetch"}'
    with pytest.raises(ProvisioningError): client(tmp_path, lambda *_: outer(bad)).config_transition_fetch("p", False)


def test_v3_response_reader_string_body_header_hash_and_status_paths(tmp_path):
    op_hash = v3.sha256(b"null")
    value = {"mode": "config-transition-fetch", "protocol_version": "v3", "operation": None, "operation_sha256": op_hash, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-transition-fetch-v1", "node", op_hash)}
    body = v3.bytes_for(value)
    string_response = outer(body); string_response.body = body.decode()
    assert client(tmp_path, lambda *_: string_response).config_transition_fetch("p", False)["operation"] is None
    for mutate in [
        lambda response: setattr(response, "status", 500),
        lambda response: response.headers.__setitem__("X-TT-Provisioning-Body-SHA256", "0" * 64),
        lambda response: response.headers.__setitem__("X-TT-Provisioning-Protocol-Version", "v3"),
    ]:
        response = outer(body); mutate(response)
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, response=response: response).config_transition_fetch("p", False)


def test_ack_rejects_bad_shape_bytes_and_binding_variants(tmp_path):
    op = operation()
    set_hash = op["operation_set_sha256"]
    authorization = artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "save", "request_sha256": HEX, "operation_set_sha256": set_hash, "old_set": [], "new_set": [], "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1")
    grant = artifact({"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "node", "authorization_sha256": authorization["sha256"], "operation_set_sha256": set_hash, "old_set": [], "new_set": [], "granted_at_ms": 3, "expires_at": v3.MAX_SAFE}, "bw07-config-fence-grant-v1")
    valid = {"mode": "config-transition-ack", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "operation_set_sha256": set_hash, "authorization": authorization, "grant": grant}
    bad_values = [
        {"mode": "wrong"},
        {**valid, "authorization": None},
        {**valid, "authorization": {**authorization, "artifact": "{}"}},
        {**valid, "grant": {**grant, "artifact": "not-json\n", "sha256": v3.sha256(b"not-json\n")}},
        {**valid, "grant": {**grant, "artifact": grant["artifact"].replace('"node_id":"node"', '"node_id":"other"'), "sha256": v3.sha256(grant["artifact"].replace('"node_id":"node"', '"node_id":"other"').encode())}},
        {**valid, "authorization": {**authorization, "artifact": "{}"}},
        {**valid, "authorization": {**authorization, "artifact": "{}\n", "sha256": v3.sha256(b"{}\n")}},
        {**valid, "authorization": {**authorization, "artifact": "not-json\n", "sha256": v3.sha256(b"not-json\n")}},
        {**valid, "authorization": {**authorization, "artifact": '{"contract_version":"bw07-config-activation-v1"}\n', "sha256": v3.sha256(b'{"contract_version":"bw07-config-activation-v1"}\n')}},
        {**valid, "authorization": {**authorization, "artifact": authorization["artifact"].replace('"old_set":[]', '"old_set":[ ]'), "sha256": v3.sha256(authorization["artifact"].replace('"old_set":[]', '"old_set":[ ]').encode())}},
        {**valid, "authorization": artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "start_fresh", "request_sha256": HEX, "operation_set_sha256": HEX, "old_set": [], "new_set": [], "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1")},
    ]
    for bad in bad_values:
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, bad=bad: outer(v3.bytes_for(bad))).config_transition_ack("p", op, [])
    spaced = f'{{"contract_version":"bw07-config-activation-v1","operation_id":"{UUID}","node_id":"node","intent":"save","request_sha256":"{HEX}","operation_set_sha256":"{HEX}","old_set":[],"new_set":[], "expires_at":{v3.MAX_SAFE}}}\n'.encode()
    for raw in [b'{"contract_version":"bw07-config-activation-v1"}\n', b"{}", spaced]:
        digest = v3.sha256(raw)
        malformed = {"artifact": raw.decode(), "sha256": digest, "signing_credential_id": "pinned", "signature": v3.inner_signature(PINNED, "bw07-config-activation-v1", UUID, "pinned", digest)}
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, malformed=malformed: outer(v3.bytes_for({**valid, "authorization": malformed}))).config_transition_ack("p", op, [])


def test_receipt_accepts_matching_explicit_signer_and_rejects_shape(tmp_path):
    receipt = v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [], 4)
    digest = v3.sha256(receipt)
    value = {"mode": "config-transition-receipt", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "receipt_sha256": digest, "committed": False, "state": "switched"}
    c = client(tmp_path, lambda *_: outer(v3.bytes_for(value)))
    assert c.config_transition_receipt("p", UUID, receipt, signer_id="active", signer_secret=SECRET)["state"] == "switched"
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for({"mode": "wrong"}))).config_transition_receipt("p", UUID, receipt)
    for patch in [
        {"receipt_sha256": "0" * 64}, {"committed": 1}, {"state": "bad"}, {"committed": False, "state": "committed"},
    ]:
        with pytest.raises(ProvisioningError):
            client(tmp_path, lambda *_, patch=patch: outer(v3.bytes_for({**value, **patch}))).config_transition_receipt("p", UUID, receipt)


def test_ack_rejects_staged_partition_common_signer_and_pointer_sets(tmp_path):
    op = operation()
    p = {"terrarium_id": "terra", "label": "temp", "producer_id": "p", "generation_id": "g", "fence": 1, "config_revision": {"id": "c", "sha256": v3.sha256(b'{"channel":0,"terrarium":"terra","label":"temp"}'), "payload": '{"channel":0,"terrarium":"terra","label":"temp"}'}, "calibration_revision": {"id": "a", "sha256": v3.sha256(b'{"temp_offset_c":0,"humidity_offset_pct":0}'), "payload": '{"temp_offset_c":0,"humidity_offset_pct":0}'}}
    added_set = v3.operation_set("save", [], [], [{"terrarium_id": "terra", "label": "temp", "old": None, "new": p}], [])
    op = {**op, "added": [{"terrarium_id": "terra", "label": "temp", "old": None, "new": p}], "operation_set_sha256": v3.sha256(added_set)}
    authorization = artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "save", "request_sha256": HEX, "operation_set_sha256": op["operation_set_sha256"], "old_set": [], "new_set": [p], "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1")
    grant = artifact({"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "node", "authorization_sha256": authorization["sha256"], "operation_set_sha256": op["operation_set_sha256"], "old_set": [], "new_set": [p], "granted_at_ms": 1, "expires_at": v3.MAX_SAFE}, "bw07-config-fence-grant-v1")
    valid = {"mode": "config-transition-ack", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "operation_set_sha256": op["operation_set_sha256"], "authorization": authorization, "grant": grant}
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for(valid))).config_transition_ack("p", op, [])
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for({**valid, "grant": {**grant, "signing_credential_id": "active"}}))).config_transition_ack("p", op, [p])
    with pytest.raises(ProvisioningError):
        client(tmp_path, lambda *_: outer(v3.bytes_for({**valid, "authorization": artifact({**json.loads(authorization["artifact"]), "new_set": []}, "bw07-config-activation-v1")}))).config_transition_ack("p", op, [p])


def test_ack_accepts_globally_sorted_multi_partition_artifact_sets(tmp_path):
    def make_pointer(terrarium, label, channel, suffix, generation="g", fence=1):
        config = f'{{"channel":{channel},"terrarium":"{terrarium}","label":"{label}"}}'
        calibration = '{"temp_offset_c":0,"humidity_offset_pct":0}'
        return {"terrarium_id": terrarium, "label": label, "producer_id": f"p{suffix}", "generation_id": generation, "fence": fence, "config_revision": {"id": f"c{suffix}", "sha256": v3.sha256(config.encode()), "payload": config}, "calibration_revision": {"id": f"a{suffix}", "sha256": v3.sha256(calibration.encode()), "payload": calibration}}
    retained = make_pointer("z", "Z", 0, "z")
    old = make_pointer("a", "A", 1, "a")
    new = make_pointer("a", "A", 2, "a", "g2", 2)
    set_bytes = v3.operation_set("save", [{"terrarium_id": "z", "label": "Z", "old": retained, "new": retained}], [{"terrarium_id": "a", "label": "A", "old": old, "new": new}], [], [])
    op = {"operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX, "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2, **json.loads(set_bytes), "operation_set_sha256": v3.sha256(set_bytes)}
    authorization = artifact({"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "save", "request_sha256": HEX, "operation_set_sha256": op["operation_set_sha256"], "old_set": [old, retained], "new_set": [new, retained], "expires_at": v3.MAX_SAFE}, "bw07-config-activation-v1")
    grant = artifact({"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "node", "authorization_sha256": authorization["sha256"], "operation_set_sha256": op["operation_set_sha256"], "old_set": [old, retained], "new_set": [new, retained], "granted_at_ms": 1, "expires_at": v3.MAX_SAFE}, "bw07-config-fence-grant-v1")
    response = {"mode": "config-transition-ack", "protocol_version": "v3", "node_id": "node", "operation_id": UUID, "operation_set_sha256": op["operation_set_sha256"], "authorization": authorization, "grant": grant}
    assert client(tmp_path, lambda *_: outer(v3.bytes_for(response))).config_transition_ack("p", op, [new]) == response
