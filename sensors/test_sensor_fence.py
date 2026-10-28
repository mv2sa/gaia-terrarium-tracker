import base64
import hashlib
import hmac
import json
import os
from unittest.mock import patch

import pytest

from sensors import sensor_fence
from sensors.sensor_mapping import _length_prefixed


def test_fence_cli_requires_apply_and_writes_exact_receipt(tmp_path, monkeypatch, capsys):
    authorization = tmp_path / "authorization.json"
    authorization.write_text(json.dumps({"envelope": {"artifact": "{}\n", "artifact_sha256": "a" * 64,
                                                         "signature": "b" * 64, "signing_credential_id": "cred"},
                                                  "payload": {}}))
    output = tmp_path / "receipt.json"
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", "A" * 43)
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "cred")
    monkeypatch.setenv("SENSOR_NODE_ID", "node")
    receipt = {"receipt": '{"activation_id":"act"}\n', "receipt_sha256": "c" * 64,
               "signature": "d" * 64, "signing_credential_id": "cred"}
    with patch.object(sensor_fence, "decode_credential_secret", return_value=b"s" * 32), \
            patch.object(sensor_fence, "apply_fence", return_value=receipt) as apply:
        assert sensor_fence.main([str(authorization), "--grant", str(authorization), "--operation-id", "op", "--premap-evidence-sha256", "a" * 64, "--manifest", str(authorization), "--rehearsal-artifact-dir", str(tmp_path), "--database", str(tmp_path / "db.sqlite"),
                                  "--output", str(output), "--apply"]) == 0
    assert json.loads(output.read_text()) == receipt
    assert os.stat(output).st_size > 0
    apply.assert_called_once()
    assert json.loads(capsys.readouterr().out)["activation_id"] == "act"


def test_fence_cli_fails_closed_without_apply_or_bad_envelope(tmp_path, monkeypatch, capsys):
    authorization = tmp_path / "authorization.json"
    authorization.write_text("{}")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", "A" * 43)
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "cred")
    monkeypatch.setenv("SENSOR_NODE_ID", "node")
    assert sensor_fence.main([str(authorization), "--grant", str(authorization), "--operation-id", "op", "--premap-evidence-sha256", "a" * 64, "--manifest", str(authorization), "--rehearsal-artifact-dir", str(tmp_path), "--database", str(tmp_path / "db"),
                              "--output", str(tmp_path / "out")]) == 1
    assert "Fence blocked" in capsys.readouterr().err


def test_fence_cli_reports_missing_file(tmp_path, capsys):
    assert sensor_fence.main([str(tmp_path / "missing"), "--grant", str(tmp_path / "missing"), "--operation-id", "op", "--premap-evidence-sha256", "a" * 64, "--manifest", str(tmp_path / "missing"), "--rehearsal-artifact-dir", str(tmp_path), "--database", str(tmp_path / "db"),
                              "--output", str(tmp_path / "out"), "--apply"]) == 1
    assert "Fence blocked" in capsys.readouterr().err


def test_fence_cli_rejects_invalid_nested_envelope_and_cleans_failed_output(tmp_path, capsys):
    authorization = tmp_path / "authorization.json"
    authorization.write_text(json.dumps({"envelope": {}, "payload": {}}))
    args = [str(authorization), "--grant", str(authorization), "--operation-id", "op",
            "--premap-evidence-sha256", "a" * 64, "--manifest", str(authorization),
            "--rehearsal-artifact-dir", str(tmp_path), "--database", str(tmp_path / "db"),
            "--output", str(tmp_path / "out"), "--apply"]
    assert sensor_fence.main(args) == 1
    assert "blocked" in capsys.readouterr().err
    assert not (tmp_path / "out").exists()


class InstrumentedSQLiteConnection:
    def __init__(self):
        self.closed = False
        self.operations = []

    def execute(self, *args, **kwargs):
        self.operations.append(("execute", args, kwargs))
        raise AssertionError("execute should not be called")

    def executemany(self, *args, **kwargs):
        self.operations.append(("executemany", args, kwargs))
        raise AssertionError("executemany should not be called")

    def commit(self):
        self.operations.append(("commit",))
        raise AssertionError("commit should not be called")

    def rollback(self):
        self.operations.append(("rollback",))
        raise AssertionError("rollback should not be called")

    def cursor(self, *args, **kwargs):
        self.operations.append(("cursor", args, kwargs))
        raise AssertionError("cursor should not be called")

    def close(self):
        self.closed = True
        self.operations.append(("close",))


@pytest.mark.parametrize(
    "malformed_assignments",
    [
        [None],
        [123],
        ["not_a_dict"],
        [True],
        [[]],
    ],
)
def test_fence_cli_signed_malformed_authorization_fails_closed(tmp_path, monkeypatch, capsys, malformed_assignments):
    secret_raw = b"s" * 32
    secret_b64 = base64.urlsafe_b64encode(secret_raw).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", secret_b64)
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "cred-fence")
    monkeypatch.setenv("SENSOR_NODE_ID", "node-fence")

    payload = {
        "contract_version": "bw07-staged-activation-v1",
        "activation_id": "act-fence-test",
        "node_id": "node-fence",
        "expires_at": 1000,
        "assignments": malformed_assignments,
    }
    artifact = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    artifact_hash = hashlib.sha256(artifact.encode("utf-8")).hexdigest()
    signature = hmac.new(
        secret_raw,
        _length_prefixed(b"bw07-staged-activation-v1", artifact_hash.encode("ascii")),
        hashlib.sha256,
    ).hexdigest()

    envelope = {
        "artifact": artifact,
        "artifact_sha256": artifact_hash,
        "signature": signature,
        "signing_credential_id": "cred-fence",
    }
    auth_file = tmp_path / "signed_authorization.json"
    auth_file.write_text(json.dumps(envelope, separators=(",", ":")))

    grant_file = tmp_path / "grant.json"
    grant_file.write_text(json.dumps({"some": "grant"}))

    manifest_file = tmp_path / "manifest.json"
    manifest_file.write_text("{}")
    rehearsal_dir = tmp_path / "rehearsal"
    rehearsal_dir.mkdir(exist_ok=True)

    output_path = tmp_path / "receipt.json"
    temp_output_path = tmp_path / "receipt.json.tmp"

    connection = InstrumentedSQLiteConnection()
    with patch.object(sensor_fence.sqlite3, "connect", return_value=connection):
        ret = sensor_fence.main([
            str(auth_file),
            "--grant", str(grant_file),
            "--operation-id", "op-1",
            "--premap-evidence-sha256", "a" * 64,
            "--manifest", str(manifest_file),
            "--rehearsal-artifact-dir", str(rehearsal_dir),
            "--database", str(tmp_path / "db.sqlite"),
            "--output", str(output_path),
            "--apply",
        ])

    captured = capsys.readouterr()
    assert ret == 1
    assert "Fence blocked: Activation authorization assignments invalid." in captured.err
    assert "Traceback" not in captured.err
    assert captured.out == ""
    assert connection.closed is True
    assert connection.operations == [("close",)]
    assert not output_path.exists()
    assert not temp_output_path.exists()


def test_fence_cli_signed_malformed_does_not_overwrite_existing_output(tmp_path, monkeypatch, capsys):
    secret_raw = b"s" * 32
    secret_b64 = base64.urlsafe_b64encode(secret_raw).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", secret_b64)
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "cred-fence")
    monkeypatch.setenv("SENSOR_NODE_ID", "node-fence")

    payload = {
        "contract_version": "bw07-staged-activation-v1",
        "activation_id": "act-fence-test",
        "node_id": "node-fence",
        "expires_at": 1000,
        "assignments": [None],
    }
    artifact = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    artifact_hash = hashlib.sha256(artifact.encode("utf-8")).hexdigest()
    signature = hmac.new(
        secret_raw,
        _length_prefixed(b"bw07-staged-activation-v1", artifact_hash.encode("ascii")),
        hashlib.sha256,
    ).hexdigest()

    envelope = {
        "artifact": artifact,
        "artifact_sha256": artifact_hash,
        "signature": signature,
        "signing_credential_id": "cred-fence",
    }
    auth_file = tmp_path / "signed_authorization.json"
    auth_file.write_text(json.dumps(envelope, separators=(",", ":")))

    grant_file = tmp_path / "grant.json"
    grant_file.write_text(json.dumps({"some": "grant"}))

    manifest_file = tmp_path / "manifest.json"
    manifest_file.write_text("{}")
    rehearsal_dir = tmp_path / "rehearsal"
    rehearsal_dir.mkdir(exist_ok=True)

    output_path = tmp_path / "receipt.json"
    output_path.write_text("prior receipt content")
    temp_output_path = tmp_path / "receipt.json.tmp"

    connection = InstrumentedSQLiteConnection()
    with patch.object(sensor_fence.sqlite3, "connect", return_value=connection):
        ret = sensor_fence.main([
            str(auth_file),
            "--grant", str(grant_file),
            "--operation-id", "op-1",
            "--premap-evidence-sha256", "a" * 64,
            "--manifest", str(manifest_file),
            "--rehearsal-artifact-dir", str(rehearsal_dir),
            "--database", str(tmp_path / "db.sqlite"),
            "--output", str(output_path),
            "--apply",
        ])

    captured = capsys.readouterr()
    assert ret == 1
    assert "Fence blocked: Activation authorization assignments invalid." in captured.err
    assert "Traceback" not in captured.err
    assert captured.out == ""
    assert connection.closed is True
    assert connection.operations == [("close",)]
    assert output_path.read_text() == "prior receipt content"
    assert not temp_output_path.exists()
