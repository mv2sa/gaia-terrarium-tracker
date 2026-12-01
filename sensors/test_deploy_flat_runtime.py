"""Regression tests for flat production deployment on Raspberry Pi (deploy-to-pi.sh).

Ensures all required runtime modules are included in the deployment script copy list,
and that sensor_daemon and retained evidence import cleanly in a flat
directory without package hierarchy.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SENSORS_DIR = REPO_ROOT / "sensors"
DEPLOY_MANIFEST = SENSORS_DIR / "pi-runtime-files.txt"


def get_deployed_sensor_files() -> list[str]:
    """Return the Python sources copied by the Pi installer."""
    return [
        Path(line).name for line in DEPLOY_MANIFEST.read_text().splitlines()
        if line.startswith("sensors/") and line.endswith(".py")
    ]


def test_deploy_script_includes_all_split_modules():
    assert {"sensor_daemon_support.py", "sensor_migration_evidence.py", "sensor_install_paths.py"} <= set(
        get_deployed_sensor_files()
    )


def test_flat_directory_sensor_daemon_starts_without_import_error(tmp_path):
    """Verify sensor_daemon runs as __main__ in a flat deploy directory without ImportError."""
    deployed_files = get_deployed_sensor_files()
    assert "sensor_daemon.py" in deployed_files
    assert "sensor_daemon_support.py" in deployed_files

    for fname in deployed_files:
        src = SENSORS_DIR / fname
        assert src.is_file(), f"Deployed file {src} does not exist"
        shutil.copy2(src, tmp_path / fname)

    # Run sensor_daemon.py directly in the flat directory.
    # Without real hardware, it should either exit with code 1 after logging
    # "Failed to initialize I2C bus" or "No sensors initialized", but NEVER fail with ImportError.
    proc = subprocess.run(
        [sys.executable, "sensor_daemon.py"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=10,
        env={**os.environ, "TERRARIUM_SENSORS_DIR": str(tmp_path)},
    )

    combined_output = proc.stdout + proc.stderr
    assert "ImportError" not in combined_output
    assert "ModuleNotFoundError" not in combined_output
    assert (
        "Starting Terrarium Sensor Daemon" in combined_output
        or proc.returncode in (0, 1, 78)
    )


def test_flat_directory_current_runtime_imports_without_migration_execution(tmp_path):
    """Only staged files may satisfy local imports, including lazy evidence validation."""
    deployed_files = get_deployed_sensor_files()
    for fname in deployed_files:
        shutil.copy2(SENSORS_DIR / fname, tmp_path / fname)
    assert [name for name in deployed_files if name.startswith("sensor_migration_")] == [
        "sensor_migration_evidence.py"
    ]
    assert "bw07_fault_manifest.py" not in deployed_files

    script = (
        "import sys, pathlib, types\n"
        "sys.path.insert(0, str(pathlib.Path.cwd()))\n"
        # Hardware-only imports are unavailable on CI; no sensor-runtime module is mocked.
        "for name in ('board', 'busio', 'adafruit_sht31d', 'adafruit_tca9548a'):\n"
        "    sys.modules[name] = types.ModuleType(name)\n"
        "import sensor_daemon, sensor_mapping, sensor_provisioning\n"
        "import sensor_migration_evidence\n"
        "from sensor_migration_evidence import parse_manifest_bytes, verify_manifest, artifact_bytes\n"
        "assert not hasattr(sensor_migration_evidence, 'prepare')\n"
        "assert not hasattr(sensor_migration_evidence, 'main')\n"
        "assert not any(name.startswith('sensor_migration_') and name != 'sensor_migration_evidence' for name in sys.modules)\n"
        "import sensor_daemon_support\n"
        "print('FLAT_IMPORT_SUCCESS')\n"
    )

    proc = subprocess.run(
        [sys.executable, "-I", "-c", script],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=10,
        env={**os.environ, "TERRARIUM_SENSORS_DIR": str(tmp_path)},
    )

    assert proc.returncode == 0, f"Import script failed:\n{proc.stderr}\n{proc.stdout}"
    assert "FLAT_IMPORT_SUCCESS" in proc.stdout
