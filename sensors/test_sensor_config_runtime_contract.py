import os
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SENSORS = ROOT / "sensors"


def run_python(source, env=None):
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(ROOT)
    if env:
        environment.update(env)
    return subprocess.run(
        [sys.executable, "-c", source], cwd=ROOT, env=environment,
        capture_output=True, text=True, check=False,
    )


def test_selector_import_is_process_start_and_invalid_values_block():
    valid = run_python(
        "import sensors.sensor_config_authority as a; print(a.resolve_config_source())",
        {"SENSOR_CONFIG_SOURCE": "server"},
    )
    assert valid.returncode == 0 and valid.stdout.strip() == "server"
    invalid = run_python("import sensors.sensor_api", {"SENSOR_CONFIG_SOURCE": "invalid"})
    assert invalid.returncode != 0
    assert "must be exactly" in invalid.stderr


def test_api_executable_uses_exact_transient_and_permanent_exit_statuses(tmp_path):
    missing_root = tmp_path / "missing"
    result = subprocess.run(
        [sys.executable, str(SENSORS / "sensor_api.py")], cwd=SENSORS,
        env={**os.environ, "SENSOR_CONFIG_SOURCE": "server", "TERRARIUM_SENSORS_DIR": str(missing_root)},
        capture_output=True, text=True, check=False,
    )
    assert result.returncode == 75
    invalid = subprocess.run(
        [sys.executable, str(SENSORS / "sensor_api.py")], cwd=SENSORS,
        env={**os.environ, "SENSOR_CONFIG_SOURCE": "invalid", "TERRARIUM_SENSORS_DIR": str(missing_root)},
        capture_output=True, text=True, check=False,
    )
    assert invalid.returncode == 78


def test_api_server_startup_refuses_missing_authority(tmp_path):
    result = run_python(
        "from fastapi.testclient import TestClient; import sensors.sensor_api as a; "
        f"a.DB_PATH=r'{tmp_path / 'missing.db'}'; "
        "\nwith TestClient(a.app): pass",
        {"SENSOR_CONFIG_SOURCE": "server"},
    )
    assert result.returncode != 0
    assert not (tmp_path / "missing.db").exists()


def test_systemd_units_share_bounded_fail_closed_restart_policy():
    for name in ("sensor-daemon.service", "sensor-api.service"):
        text = (SENSORS / name).read_text()
        assert "EnvironmentFile=-/etc/terrarium-sensors/sensor-authority.env" in text
        assert "Restart=on-failure" in text
        assert "RestartSec=10" in text
        assert "RestartPreventExitStatus=78" in text
        assert "StartLimitIntervalSec=300" in text
        assert "StartLimitBurst=5" in text


def test_deploy_copies_authority_module_and_backs_up_both_units():
    text = (ROOT / "deploy-to-pi.sh").read_text()
    assert 'cp "${REPO_DIR}/sensors/sensor_config_authority.py"' in text
    assert 'backup_and_install_unit "${UNIT_SRC}" "${UNIT_DEST}"' in text
    assert 'backup_and_install_unit "${REPO_DIR}/sensors/sensor-api.service"' in text
    assert text.count("backup_and_install_unit ") == 2
    assert "backup_and_install_unit()" in text


def test_deploy_copies_all_d4_runtime_modules_and_publication_is_off_by_default():
    text = (ROOT / "deploy-to-pi.sh").read_text()
    for module in ("sensor_transition_store.py", "sensor_transition_worker.py",
                   "sensor_sender_scheduler.py", "sensor_assignment_v3.py"):
        assert f'cp "${{REPO_DIR}}/sensors/{module}"' in text
    daemon = (SENSORS / "sensor_daemon.py").read_text()
    assert 'os.getenv("SENSOR_CONFIG_SYNC_ENABLED", "") == "1"' in daemon


def test_snapshot_prevents_relabel_when_active_pointer_changes():
    script = r'''
import sys
from unittest.mock import MagicMock
for name in ('board','busio','adafruit_sht31d','adafruit_tca9548a'):
    sys.modules[name]=MagicMock()
import sensors.sensor_daemon as d
old={'terrarium_id':'terra','label':'Probe','producer_id':'producer-old','generation_id':'generation-old','config_revision_id':'config-old','calibration_revision_id':'calibration-old'}
snapshot={('terra','Probe'):(old,b'old-config',b'old-calibration')}
provider=MagicMock(return_value=({**old,'generation_id':'generation-new'},b'new',b'new'))
captured=MagicMock(side_effect=d.SensorOutboxError('assignment no longer active'))
local=MagicMock()
d.OUTBOX_ASSIGNMENT_PROVIDER=provider
d._mapping_active=lambda:False
d._outbox_store=lambda:MagicMock(capture_readings=captured)
d._local_sample=local
d.sqlite3.connect=MagicMock(return_value=MagicMock())
d.persist_terrarium_readings('2026-08-07T00:00:00','terra',{'Probe':{'temp_c':22,'humidity_pct':50}},0,snapshot)
assert not provider.called
assert captured.call_args.args[0]['generation_id']=='generation-old'
assert local.call_count==1
'''
    result = run_python(script)
    assert result.returncode == 0, result.stderr


def test_daemon_server_startup_uses_distinct_exit_statuses():
    template = r'''
import sys
from unittest.mock import MagicMock
for name in ('board','busio','adafruit_sht31d','adafruit_tca9548a'):
    sys.modules[name]=MagicMock()
import sensors.sensor_daemon as d
d.CONFIG_SOURCE='server'
d.init_db=lambda:None
d.load_runtime_config=MagicMock(side_effect=d.ERROR('blocked'))
d.main()
'''
    for error, status in (("SensorConfigTransientError", 75), ("SensorConfigAuthorityError", 78)):
        result = run_python(template.replace("ERROR", error))
        assert result.returncode == status
