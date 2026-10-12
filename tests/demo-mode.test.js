'use strict';

const {
  DEMO_TERRARIUM_PREFIX,
  DEMO_PI_TIMESTAMP,
  isDemoTerrariumId,
  assertNonDemoTerrariumScope,
  demoPiFixture,
  createDemoPiClientOptions
} = require('../lib/demo-mode');
const { createPiClient } = require('../lib/pi-fetch');

describe('demo-mode foundation', () => {
  test('identifies only explicit demo-prefixed terrarium ids', () => {
    expect(DEMO_TERRARIUM_PREFIX).toBe('demo-');
    expect(isDemoTerrariumId('demo-tropical')).toBe(true);
    expect(isDemoTerrariumId('primary')).toBe(false);
    expect(isDemoTerrariumId('')).toBe(false);
    expect(isDemoTerrariumId(null)).toBe(false);
  });

  test('fails closed before demo ids can resolve against real storage', () => {
    expect(assertNonDemoTerrariumScope('primary')).toBe(true);
    try {
      assertNonDemoTerrariumScope('demo-tropical');
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('DEMO_TERRARIUM_SCOPE');
      expect(err.message).toContain('must not resolve against real data storage');
    }
  });

  test('returns deterministic demo Pi fixtures for supported GET endpoints', async () => {
    expect(demoPiFixture({ path: '/api/sensors/latest?terrarium=demo-tropical' })).toMatchObject({
      timestamp: DEMO_PI_TIMESTAMP,
      demo: true,
      probes: { 'Demo Upper': { temp_c: 24.2 } }
    });
    expect(demoPiFixture({ path: '/api/sensors/history?terrarium=demo-tropical' })).toHaveLength(2);
    expect(demoPiFixture({ path: '/api/sensors/scan' })).toMatchObject({ demo: true, detected_channels: [0, 1] });
    expect(demoPiFixture({ path: '/api/sensors/map' })).toMatchObject({ demo: true, probes: [expect.objectContaining({ label: 'Demo Upper' })] });
    expect(demoPiFixture({ path: '/api/sensors/latest', method: 'POST' })).toBeUndefined();
    expect(demoPiFixture({ path: '/api/unknown' })).toBeUndefined();
    expect(demoPiFixture()).toBeUndefined();
  });

  test('demo Pi client options force fixture-only behavior', async () => {
    expect(createDemoPiClientOptions()).toMatchObject({ live: false });
    const fetchImpl = jest.fn();
    const client = createPiClient(createDemoPiClientOptions({ baseUrl: 'http://should-not-be-called.local', fetchImpl }));
    await expect(client.getJson('/api/sensors/latest?terrarium=demo-tropical'))
      .resolves.toMatchObject({ demo: true });
    await expect(client.getJson('/api/unknown'))
      .rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    await expect(client.postJson('/api/sensors/history/exists', { probes: [] }))
      .rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
