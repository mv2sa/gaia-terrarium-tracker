import copy
import hashlib
import hmac

import pytest

from sensors.sensor_fence_grant import (
    CONTRACT_VERSION,
    canonical_artifact,
    create_fence_grant,
    verify_fence_grant,
)


SECRET = b"s" * 32
FIELDS = {
    "activation_id": "activation",
    "node_id": "node",
    "operation_id": "operation",
    "authorization_sha256": "a" * 64,
    "premap_evidence_manifest_sha256": "b" * 64,
    "granted_at_ms": 999,
    "authorization_expires_at": 1,
}


def test_fence_grant_round_trip_and_boundaries():
    grant = create_fence_grant(FIELDS, "credential", SECRET)
    assert verify_fence_grant(grant, SECRET) == {"contract_version": CONTRACT_VERSION, **FIELDS}
    with pytest.raises(ValueError, match="artifact"):
        create_fence_grant({**FIELDS, "granted_at_ms": 1000}, "credential", SECRET)


@pytest.mark.parametrize("mutation", [
    lambda value: value.update(contract_version="wrong"),
    lambda value: value.update(activation_id=""),
    lambda value: value.update(authorization_sha256="a" * 63),
    lambda value: value.update(granted_at_ms=True),
])
def test_rejects_invalid_artifact_fields(mutation):
    value = {"contract_version": CONTRACT_VERSION, **FIELDS}
    mutation(value)
    with pytest.raises(ValueError, match="artifact"):
        canonical_artifact(value)


def test_rejects_envelope_hash_signature_and_noncanonical_artifact():
    grant = create_fence_grant(FIELDS, "credential", SECRET)
    wrong_hash = copy.deepcopy(grant); wrong_hash["artifact_sha256"] = "0" * 64
    with pytest.raises(ValueError, match="envelope"):
        verify_fence_grant(wrong_hash, SECRET)
    wrong_signature = copy.deepcopy(grant); wrong_signature["signature"] = "0" * 64
    with pytest.raises(ValueError, match="signature"):
        verify_fence_grant(wrong_signature, SECRET)
    noncanonical = copy.deepcopy(grant); noncanonical["artifact"] = grant["artifact"].replace(":", ": ", 1)
    noncanonical["artifact_sha256"] = hashlib.sha256(noncanonical["artifact"].encode()).hexdigest()
    from sensors.sensor_fence_grant import hmac_base
    noncanonical["signature"] = hmac.new(SECRET, hmac_base(noncanonical["artifact_sha256"]), hashlib.sha256).hexdigest()
    with pytest.raises(ValueError, match="artifact"):
        verify_fence_grant(noncanonical, SECRET)
