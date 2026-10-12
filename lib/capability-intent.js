'use strict';

const CAPABILITIES = Object.freeze({
  CAMERA: 'camera',
  SENSORS: 'sensors'
});

function normalizeCapabilityFlag(value) {
  if (value === true) return 'enabled';
  if (value === false) return 'disabled';
  return 'unspecified';
}

function capabilityIntentForTerrarium(terrarium = {}) {
  const source = terrarium || {};
  return {
    terrariumId: source.id || null,
    camera: normalizeCapabilityFlag(source.has_camera),
    sensors: normalizeCapabilityFlag(source.has_sensors)
  };
}

function capabilityChecklistItems(terrarium = {}) {
  const intent = capabilityIntentForTerrarium(terrarium);
  return [
    {
      id: 'camera',
      capability: CAPABILITIES.CAMERA,
      status: intent.camera,
      label: intent.camera === 'enabled' ? 'Camera configured' : 'Camera not configured',
      required: intent.camera === 'enabled',
      action: intent.camera === 'enabled' ? 'Verify camera frames are landing in TIMELAPSE_DIR.' : 'Enable camera only if this terrarium has local snapshot ingestion.'
    },
    {
      id: 'sensors',
      capability: CAPABILITIES.SENSORS,
      status: intent.sensors,
      label: intent.sensors === 'enabled' ? 'Sensors configured' : 'Sensors not configured',
      required: intent.sensors === 'enabled',
      action: intent.sensors === 'enabled' ? 'Verify Pi connectivity and sensor assignment.' : 'Enable sensors only after the Pi API and probe labels are ready.'
    }
  ];
}

function backupScopeForCapabilities(terrarium = {}) {
  const intent = capabilityIntentForTerrarium(terrarium);
  return {
    terrariumId: intent.terrariumId,
    includeCameraUploads: intent.camera === 'enabled',
    includeGeneratedTimelapse: intent.camera === 'enabled',
    includeSensorCache: intent.sensors === 'enabled',
    notes: [
      intent.camera === 'enabled'
        ? 'Camera-derived uploads and generated timelapse artifacts are in scope for this terrarium.'
        : 'Camera artifacts are out of scope unless the camera capability is enabled.',
      intent.sensors === 'enabled'
        ? 'Per-terrarium sensor cache is in scope; live Pi service state is not.'
        : 'Sensor cache is out of scope unless the sensors capability is enabled.'
    ]
  };
}

module.exports = {
  CAPABILITIES,
  normalizeCapabilityFlag,
  capabilityIntentForTerrarium,
  capabilityChecklistItems,
  backupScopeForCapabilities
};
