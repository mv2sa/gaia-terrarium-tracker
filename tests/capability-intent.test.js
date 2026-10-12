'use strict';

const {
  CAPABILITIES,
  normalizeCapabilityFlag,
  capabilityIntentForTerrarium,
  capabilityChecklistItems,
  backupScopeForCapabilities
} = require('../lib/capability-intent');

describe('capability-intent', () => {
  test('normalizes capability flags without guessing missing values', () => {
    expect(normalizeCapabilityFlag(true)).toBe('enabled');
    expect(normalizeCapabilityFlag(false)).toBe('disabled');
    expect(normalizeCapabilityFlag(undefined)).toBe('unspecified');
    expect(normalizeCapabilityFlag('true')).toBe('unspecified');
  });

  test('extracts camera and sensor intent from a terrarium registry entry', () => {
    expect(capabilityIntentForTerrarium({
      id: 'primary',
      has_camera: true,
      has_sensors: false
    })).toEqual({
      terrariumId: 'primary',
      camera: 'enabled',
      sensors: 'disabled'
    });
    expect(capabilityIntentForTerrarium()).toEqual({
      terrariumId: null,
      camera: 'unspecified',
      sensors: 'unspecified'
    });
    expect(capabilityIntentForTerrarium(null)).toEqual({
      terrariumId: null,
      camera: 'unspecified',
      sensors: 'unspecified'
    });
  });

  test('builds checklist items from capability intent', () => {
    const items = capabilityChecklistItems({ id: 'primary', has_camera: true, has_sensors: false });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'camera',
      capability: CAPABILITIES.CAMERA,
      status: 'enabled',
      required: true,
      label: 'Camera configured'
    });
    expect(items[1]).toMatchObject({
      id: 'sensors',
      capability: CAPABILITIES.SENSORS,
      status: 'disabled',
      required: false,
      label: 'Sensors not configured'
    });
    const unspecified = capabilityChecklistItems();
    expect(unspecified[0]).toMatchObject({
      id: 'camera',
      status: 'unspecified',
      required: false,
      label: 'Camera not configured'
    });
    expect(unspecified[1]).toMatchObject({
      id: 'sensors',
      status: 'unspecified',
      required: false,
      label: 'Sensors not configured'
    });
    const sensorsEnabled = capabilityChecklistItems({ has_sensors: true });
    expect(sensorsEnabled[1]).toMatchObject({
      status: 'enabled',
      required: true,
      label: 'Sensors configured'
    });
    expect(sensorsEnabled[1].action).toContain('Verify Pi connectivity');
  });

  test('maps capability intent to future backup scope', () => {
    const enabled = backupScopeForCapabilities({ id: 'primary', has_camera: true, has_sensors: true });
    expect(enabled).toMatchObject({
      terrariumId: 'primary',
      includeCameraUploads: true,
      includeGeneratedTimelapse: true,
      includeSensorCache: true
    });
    expect(enabled.notes.join(' ')).toContain('live Pi service state is not');

    const disabled = backupScopeForCapabilities({ id: 'secondary', has_camera: false, has_sensors: false });
    expect(disabled).toMatchObject({
      terrariumId: 'secondary',
      includeCameraUploads: false,
      includeGeneratedTimelapse: false,
      includeSensorCache: false
    });
    expect(disabled.notes.join(' ')).toContain('out of scope unless');

    const mixed = backupScopeForCapabilities({ id: 'mixed', has_camera: true, has_sensors: false });
    expect(mixed.includeCameraUploads).toBe(true);
    expect(mixed.includeSensorCache).toBe(false);
    const sensorOnly = backupScopeForCapabilities({ id: 'sensor-only', has_camera: false, has_sensors: true });
    expect(sensorOnly.includeCameraUploads).toBe(false);
    expect(sensorOnly.includeSensorCache).toBe(true);
    expect(backupScopeForCapabilities().terrariumId).toBeNull();
  });
});
