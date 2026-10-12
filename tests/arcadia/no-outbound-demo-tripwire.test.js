'use strict';

const { installOutboundTripwire } = require('./support/outbound-tripwire');
const { wrapPiClientForDemo } = require('../../lib/arcadia/demo-pi-adapter');
const { buildDemoRenderState, resolveDemoTimelapseClipStats } = require('../../lib/arcadia/demo-timelapse');
const { resolveDemoAsset } = require('../../lib/arcadia/asset-resolver');
const { buildFixedScenario, materializeToTempWorkspace, assertRawHistoryMaterialized } = require('./support');

describe('provider-free retained demo no-outbound tripwire', () => {
  let tripwire;
  beforeEach(() => { tripwire = installOutboundTripwire(); });
  afterEach(() => { tripwire.restore(); });

  test('sensor adapter never calls the live Pi for demo requests', async () => {
    const live = { getJson: jest.fn(() => global.fetch('https://example.invalid/live-pi')) };
    const original = live.getJson;
    const wrapped = wrapPiClientForDemo(live, {
      isDemoId: id => id === 'demo-arcadia', demoPiClient: { getJson: async () => ({ from: 'demo-fixture' }) }
    });
    expect(await wrapped.getJson('/api/sensors/latest?terrarium=demo-arcadia&label=probe1')).toEqual({ from: 'demo-fixture' });
    expect(original).not.toHaveBeenCalled();
    tripwire.assertNoOutboundCalls();
  });
  test('raw scenario, uploads and manual profiles materialize without subprocess, provider or live media access', () => {
    const scenario = buildFixedScenario();
    const workspace = materializeToTempWorkspace(scenario);
    try {
      assertRawHistoryMaterialized(workspace.paths, scenario);
      expect(scenario.uploads.every(upload => !upload.photo_award_score)).toBe(true);
      expect(scenario.baseline.care_profiles[0].source).toBe('keeper');
      tripwire.assertNoOutboundCalls();
    } finally { workspace.cleanup(); }
  });
  test('timelapse clip and poster resolve only committed assets', () => {
    const state = buildDemoRenderState({ dateFactory: () => new Date('2026-06-18T20:00:00Z') });
    expect(state.status).toBe('idle');
    expect(resolveDemoTimelapseClipStats().exists).toBe(true);
    expect(resolveDemoAsset(state.outputPath).ok).toBe(true);
    expect(resolveDemoAsset(state.posterUrl).ok).toBe(true);
    tripwire.assertNoOutboundCalls();
  });
  test('tripwire detects subprocess and network regressions', () => {
    expect(() => require('child_process').spawn('/bin/true', [])).toThrow(/Arcadia outbound tripwire/);
    expect(() => global.fetch('https://example.invalid/')).toThrow(/Arcadia outbound tripwire/);
  });
});
