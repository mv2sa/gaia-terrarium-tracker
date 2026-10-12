"""Shared fixtures, test constants, and mock data generators for recovery protocol tests."""

from __future__ import annotations

import hashlib
from typing import Any

from sensors.sensor_recovery_protocol import PAIR_EXPIRY_MS

# Synthetic test vector constants matching parent & Node writer contract
TEST_KEY = bytes([0x11]) * 32
TEST_RECOVERY_ID = "a" * 32
TEST_RECOVERY_ROOT_ID = "11111111-1111-4111-8111-111111111111"
TEST_INSTALLATION_ID = "22222222-2222-4222-8222-222222222222"
TEST_OPERATION_ID = "33333333-3333-4333-8333-333333333333"
TEST_NODE_ID = "node-a"
TEST_FRESH_CREDENTIAL_ID = "credential-new-a"
TEST_ENDPOINT = "https://recovery.invalid"
TEST_ARCHIVE_SHA256 = "a" * 64
TEST_DLA_ROOT_SHA256 = "b" * 64

CFG_TEXT_STRICT = '{"channel":0,"terrarium":"terra","label":"temp"}'
CAL_TEXT_STRICT = '{"temp_offset_c":0,"humidity_offset_pct":0}'
CFG_BYTES_STRICT = CFG_TEXT_STRICT.encode("utf-8")
CAL_BYTES_STRICT = CAL_TEXT_STRICT.encode("utf-8")
CFG_SHA_STRICT = hashlib.sha256(CFG_BYTES_STRICT).hexdigest()
CAL_SHA_STRICT = hashlib.sha256(CAL_BYTES_STRICT).hexdigest()

CFG_TEXT_LEGACY = '{\n  "terrarium": "terra",\n  "label": "temp",\n  "channel": 0\n}\n'
CAL_TEXT_LEGACY = '{\n  "temp_offset_c": 0,\n  "humidity_offset_pct": 0\n}\n'
CFG_BYTES_LEGACY = CFG_TEXT_LEGACY.encode("utf-8")
CAL_BYTES_LEGACY = CAL_TEXT_LEGACY.encode("utf-8")
CFG_SHA_LEGACY = hashlib.sha256(CFG_BYTES_LEGACY).hexdigest()
CAL_SHA_LEGACY = hashlib.sha256(CAL_BYTES_LEGACY).hexdigest()


def make_test_r(kind: str = "config", profile: str = "strict") -> dict[str, Any]:
    if kind == "config":
        b = CFG_BYTES_STRICT if profile == "strict" else CFG_BYTES_LEGACY
        s = CFG_SHA_STRICT if profile == "strict" else CFG_SHA_LEGACY
        return {"id": "cfg-1", "sha256": s, "payload_hex": b.hex()}
    b = CAL_BYTES_STRICT if profile == "strict" else CAL_BYTES_LEGACY
    s = CAL_SHA_STRICT if profile == "strict" else CAL_SHA_LEGACY
    return {"id": "cal-1", "sha256": s, "payload_hex": b.hex()}


def make_test_q(
    terrarium_id: str = "terra",
    label_val: str = "temp",
    max_archived_fence: int = 6,
    channel: int = 0,
    profile: str = "strict",
) -> dict[str, Any]:
    if channel == 0 and terrarium_id == "terra" and label_val == "temp":
        cfg_r = make_test_r("config", profile)
    else:
        cfg_text = f'{{"channel":{channel},"terrarium":"{terrarium_id}","label":"{label_val}"}}'
        cfg_b = cfg_text.encode("utf-8")
        cfg_r = {"id": f"cfg-{channel}", "sha256": hashlib.sha256(cfg_b).hexdigest(), "payload_hex": cfg_b.hex()}
    cal_r = make_test_r("calibration", profile)
    return {
        "terrarium_id": terrarium_id,
        "label": label_val,
        "max_archived_fence": max_archived_fence,
        "config_revision": cfg_r,
        "calibration_revision": cal_r,
    }


def make_test_p(
    terrarium_id: str = "terra",
    label_val: str = "temp",
    producer_id: str = "p-a",
    generation_id: str = "g-old-a",
    fence: int = 7,
    channel: int = 0,
    profile: str = "strict",
) -> dict[str, Any]:
    q = make_test_q(terrarium_id, label_val, channel=channel, profile=profile)
    return {
        "terrarium_id": terrarium_id,
        "label": label_val,
        "producer_id": producer_id,
        "generation_id": generation_id,
        "fence": fence,
        "config_revision": q["config_revision"],
        "calibration_revision": q["calibration_revision"],
    }


def make_test_owner_input() -> dict[str, Any]:
    return {
        "contract_version": "bw07-recovery-owner-input-v1",
        "recovery_id": TEST_RECOVERY_ID,
        "recovery_root_id": TEST_RECOVERY_ROOT_ID,
        "installation_id": TEST_INSTALLATION_ID,
        "archive_sha256": TEST_ARCHIVE_SHA256,
        "dla_root_sha256": TEST_DLA_ROOT_SHA256,
        "endpoint": TEST_ENDPOINT,
        "nodes": [
            {
                "node_id": TEST_NODE_ID,
                "fresh_credential_id": TEST_FRESH_CREDENTIAL_ID,
                "operation_id": TEST_OPERATION_ID,
                "scopes": [make_test_q()],
            }
        ],
    }


def make_b_fields(owner_sha: str) -> dict[str, Any]:
    return {
        "recovery_id": TEST_RECOVERY_ID,
        "recovery_root_id": TEST_RECOVERY_ROOT_ID,
        "installation_id": TEST_INSTALLATION_ID,
        "archive_sha256": TEST_ARCHIVE_SHA256,
        "dla_root_sha256": TEST_DLA_ROOT_SHA256,
        "owner_input_sha256": owner_sha,
        "endpoint": TEST_ENDPOINT,
        "node_id": TEST_NODE_ID,
        "fresh_credential_id": TEST_FRESH_CREDENTIAL_ID,
        "operation_id": TEST_OPERATION_ID,
    }


def make_valid_pair_doc(owner_sha: str) -> dict[str, Any]:
    return {
        "contract_version": "bw07-recovery-pair-v1",
        **make_b_fields(owner_sha),
        "state": "prepared",
        "nonce": "1" * 64,
        "issued_at_ms": 1700000000000,
        "expires_at_ms": 1700000000000 + PAIR_EXPIRY_MS,
        "scopes": [make_test_q()],
    }
