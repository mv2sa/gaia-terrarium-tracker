'use strict';

test('composition activation signer fails closed when no active credential exists', () => {
  let serviceOptions;
  jest.resetModules();
  jest.doMock('../lib/services/sensor-authority', () => ({
    createSensorAuthorityService: options => {
      serviceOptions = options;
      return {
        open: () => ({ prepare: () => ({ get: () => undefined }) })
      };
    }
  }));
  jest.doMock('../lib/services/sensor-assignment-machine', () => ({
    createSensorAssignmentMachine: () => ({})
  }));
  jest.isolateModules(() => {
    const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
    createSensorAuthorityGroup({
      env: { SENSOR_AUTHORITY_ENABLED: '0' },
      notesDir: '/notes',
      authDir: '/notes/auth',
      fs: {},
      Database: function Database() {}
    });
  });
  expect(() => serviceOptions.signActivationAuthorization({
    nodeId: 'node', contractVersion: 'contract-v1', artifactSha256: 'a'.repeat(64)
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ACTIVATION_SIGNER_UNAVAILABLE' }));
  jest.dontMock('../lib/services/sensor-authority');
  jest.dontMock('../lib/services/sensor-assignment-machine');
});
