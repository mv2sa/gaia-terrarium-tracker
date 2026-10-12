'use strict';

const DEMO_TERRARIUM_PREFIX = 'demo-';
const DEMO_PI_TIMESTAMP = '2026-01-01T12:00:00.000Z';

function isDemoTerrariumId(value) {
  return typeof value === 'string' && value.startsWith(DEMO_TERRARIUM_PREFIX);
}

function assertNonDemoTerrariumScope(terrariumId) {
  if (isDemoTerrariumId(terrariumId)) {
    const err = new Error(`Demo terrarium id "${terrariumId}" must not resolve against real data storage.`);
    err.code = 'DEMO_TERRARIUM_SCOPE';
    throw err;
  }
  return true;
}

function demoPiFixture({ path, method = 'GET' } = {}) {
  if (method !== 'GET') return undefined;
  if (String(path || '').startsWith('/api/sensors/latest')) {
    return {
      timestamp: DEMO_PI_TIMESTAMP,
      heater_active: false,
      probes: {
        'Demo Upper': { temp_c: 24.2, humidity_pct: 63 },
        'Demo Lower': { temp_c: 21.8, humidity_pct: 78 }
      },
      computed: {
        vertical_temp_gradient_c: 2.4,
        humidity_spread_pct: 15
      },
      demo: true
    };
  }
  if (String(path || '').startsWith('/api/sensors/history')) {
    return [
      { timestamp: '2026-01-01T11:45:00', probes: { 'Demo Upper': { temp_c: 24, humidity_pct: 62 } }, demo: true },
      { timestamp: '2026-01-01T12:00:00', probes: { 'Demo Upper': { temp_c: 24.2, humidity_pct: 63 } }, demo: true }
    ];
  }
  if (String(path || '') === '/api/sensors/scan') {
    return { detected_channels: [0, 1], unassigned_detected: [], channels: [{ channel: 0, label: 'Demo Upper' }], demo: true };
  }
  if (String(path || '') === '/api/sensors/map') {
    return { probes: [{ channel: 0, terrarium: 'demo-tropical', label: 'Demo Upper' }], demo: true };
  }
  return undefined;
}

function createDemoPiClientOptions(baseOptions = {}) {
  return {
    ...baseOptions,
    fixtureResolver: demoPiFixture,
    live: false
  };
}

module.exports = {
  DEMO_TERRARIUM_PREFIX,
  DEMO_PI_TIMESTAMP,
  isDemoTerrariumId,
  assertNonDemoTerrariumScope,
  demoPiFixture,
  createDemoPiClientOptions
};
