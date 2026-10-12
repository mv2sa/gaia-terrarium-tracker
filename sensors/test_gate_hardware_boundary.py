"""The x64 gate validates mocked acquisition, not physical GPIO helper execution."""

import sys
from unittest.mock import MagicMock


def test_gate_acquisition_uses_hardware_mocks():
    from sensors import test_sensors

    for name in ("board", "busio", "adafruit_sht31d", "adafruit_tca9548a"):
        assert isinstance(sys.modules[name], MagicMock)
        assert isinstance(getattr(test_sensors.daemon, name), MagicMock)
    assert not any(name == "adafruit_blinka" or name.startswith("adafruit_blinka.") for name in sys.modules)
