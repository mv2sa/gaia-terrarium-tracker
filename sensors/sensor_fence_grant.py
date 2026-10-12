"""Independent canonical BW-07 fence-grant-v1 artifact and HMAC helpers."""
import hashlib
import hmac
import json

CONTRACT_VERSION = "bw07-fence-grant-v1"
ARTIFACT_KEYS = (
    "contract_version", "activation_id", "node_id", "operation_id",
    "authorization_sha256", "premap_evidence_manifest_sha256",
    "granted_at_ms", "authorization_expires_at",
)
ENVELOPE_KEYS = ("artifact", "artifact_sha256", "signature", "signing_credential_id")


def _lp(value):
    raw = value.encode("utf-8")
    return len(raw).to_bytes(8, "big") + raw


def hmac_base(artifact_hash):
    return _lp(CONTRACT_VERSION) + _lp(artifact_hash)


def canonical_artifact(value):
    if tuple(value) != ARTIFACT_KEYS or value.get("contract_version") != CONTRACT_VERSION:
        raise ValueError("Invalid fence grant artifact")
    ids = ("activation_id", "node_id", "operation_id")
    hashes = ("authorization_sha256", "premap_evidence_manifest_sha256")
    times = ("granted_at_ms", "authorization_expires_at")
    if (
        not all(isinstance(value.get(key), str) and value[key] for key in ids)
        or not all(isinstance(value.get(key), str) and len(value[key]) == 64 for key in hashes)
        or not all(
            isinstance(value.get(key), int) and not isinstance(value[key], bool) and value[key] >= 0
            for key in times
        )
        or value["granted_at_ms"] >= value["authorization_expires_at"] * 1000
    ):
        raise ValueError("Invalid fence grant artifact")
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"


def create_fence_grant(fields, signing_credential_id, secret):
    artifact = canonical_artifact({"contract_version": CONTRACT_VERSION, **fields})
    digest = hashlib.sha256(artifact.encode()).hexdigest()
    return {
        "artifact": artifact,
        "artifact_sha256": digest,
        "signature": hmac.new(secret, hmac_base(digest), hashlib.sha256).hexdigest(),
        "signing_credential_id": signing_credential_id,
    }


def verify_fence_grant(envelope, secret):
    artifact_hash = hashlib.sha256(envelope["artifact"].encode()).hexdigest()
    if tuple(envelope) != ENVELOPE_KEYS or artifact_hash != envelope["artifact_sha256"]:
        raise ValueError("Invalid fence grant envelope")
    expected = hmac.new(secret, hmac_base(envelope["artifact_sha256"]), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(envelope["signature"], expected):
        raise ValueError("Invalid fence grant signature")
    parsed = json.loads(envelope["artifact"])
    if canonical_artifact(parsed) != envelope["artifact"]:
        raise ValueError("Invalid fence grant artifact")
    return parsed
