'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPristineNativeDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/native-qualification-db');
const { createMasterFixture } = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const { exerciseRealNativeCutRefusal } = require('../tools/blue-whale/bw-c20-durable-admission/native-cut-refusal');
const { prepareCandidate, sealCandidate } = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { PublicationIntegrityError } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
const { runNativeQualification } = require('../tools/blue-whale/bw-c20-durable-admission/native-qualification');

describe('Actual native cut admission boundary', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-native-refusal-')); fs.chmodSync(root, 0o700); });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });

  test('Pristine preparation and real seal refuse before any downstream callbacks or files', async () => {
    const native = createPristineNativeDbFixture({ scratchRoot: path.join(root, 'native'), scale: 16 });
    const recorded = createMasterFixture({ root: path.join(root, 'recorded'), scale: 16 });
    try {
      let cursorLookups = 0;
      const observedRecorder = new Proxy(recorded.dbFixture.recorder, {
        get(target, key, receiver) {
          if (key === 'cursor') cursorLookups++;
          return Reflect.get(target, key, receiver);
        }
      });
      const result = await exerciseRealNativeCutRefusal({ dbFixture: native, borrowedRecorder: observedRecorder });
      expect(result.status).toBe('PASS');
      expect(result.refused).toEqual(['actual-prepare-pristine-refused', 'actual-prepare-recorded-cohort-refused',
        'actual-seal-before-drain-cursor-oracle-refused']);
      expect(result.downstreamCalls).toBe(0);
      expect(cursorLookups).toBe(0);
      expect(result.positiveNativeAdmission).toBe('UNMET/HELD');
    } finally { native.close(); recorded.close(); }
  });

  test.each([{ ordinal: 'abc' }, { format: 'x' }, { ordinal: 1.5 }])('Malformed ordinary parent stays a typed publication failure (%j)', parentPublication => {
    expect(() => prepareCandidate({ fixtureBinding: { fixtureId: 'f', incarnations: {} }, parentPublication,
      dbRecorder: {}, filePublisher: {} })).toThrow(PublicationIntegrityError);
  });

  test('Seal entry rejects a forged context before barrier drain', async () => {
    const drain = jest.fn();
    await expect(sealCandidate({ candidate: { sourceContext: { root: 'A' } }, barrier: { drain },
      sealRoot: path.join(root, 'seals') })).rejects.toMatchObject({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' });
    expect(drain).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'seals'))).toBe(false);
  });

  test('Direct arbitrary native terrarium qualification ignores ambient terrarium overrides', async () => {
    const old = process.env.BW_NATIVE_TERRARIUM_ID;
    try {
      process.env.BW_NATIVE_TERRARIUM_ID = 'ignored-environment-scope';
      const result = await runNativeQualification({ scratchRoot: path.join(root, 'direct-forest'), scale: 16, terrariumId: 'forest-1' });
      expect(result.workflows.assignment.status).toBe('PASSED');
      expect(result.workflows.negativeCuts.actualCoordinatorRefusal.status).toBe('PASS');
      expect(process.env.BW_NATIVE_TERRARIUM_ID).toBe('ignored-environment-scope');
    } finally {
      if (old === undefined) delete process.env.BW_NATIVE_TERRARIUM_ID;
      else process.env.BW_NATIVE_TERRARIUM_ID = old;
    }
  });
});
