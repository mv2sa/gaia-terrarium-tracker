import json
import os
from unittest.mock import patch

from sensors import sensor_fence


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
