'use strict';

const { convertSeedFileToLegacy } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-wire');
const lengthPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-policy');
const weightPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-policy');

const TERRARIUM = 'terra-wire-7';
const LENGTH_PATH = `${TERRARIUM}/care/resident-length-preferences.json`;
const WEIGHT_PATH = `${TERRARIUM}/care/resident-weight-preferences.json`;
const SEAL = 'd'.repeat(64);
const PARENT = 'e'.repeat(64);
const LENGTH_BYTES = Buffer.from('{"version":1,"residents":{"resident-1":{"unit":"mm"}}}\n');
const WEIGHT_BYTES = Buffer.from('{"version":1,"residents":{"resident-w1":{"unit":"g"}}}\n');

function stateWithOldEntries(path) {
  const existing = { root: 'N', path, version: '8', preferenceVersion: '8',
    rawSize: '3', bytes: Buffer.from('old'), media: null };
  const unrelated = { root: 'R', path: 'unrelated.json', version: '6',
    bytes: Buffer.from('keep'), media: { mtimeMs: 123, ownerTerrarium: 'other' } };
  return { state: new Map([[`N:${path}`, existing], ['R:unrelated.json', unrelated]]), existing, unrelated };
}

function snapshotState(state) {
  return [...state].map(([key, value]) => ({ key, value, fields: { ...value,
    bytes: Buffer.isBuffer(value.bytes) ? Buffer.from(value.bytes) : value.bytes,
    media: value.media && typeof value.media === 'object' ? { ...value.media } : value.media } }));
}

function expectStateUnchanged(state, snapshot) {
  expect([...state.keys()]).toEqual(snapshot.map(entry => entry.key));
  for (const entry of snapshot) {
    expect(state.get(entry.key)).toBe(entry.value);
    expect(state.get(entry.key)).toEqual(entry.fields);
  }
}

describe('BW-C20 preference seed postimage wire cohesion', () => {
  test.each([
    {
      family: 'length', category: 'care_preference', path: LENGTH_PATH, bytes: LENGTH_BYTES,
      expectedRow: {
        sequence: '17', parentDigest: PARENT, root: 'N', path: LENGTH_PATH,
        operation: 'replace', operationId: `seed-op-N-${LENGTH_PATH}`,
        beforeVersion: '0', afterVersion: '1', category: 'care_preference', seed: true,
        payloads: [{ path: 'file-payloads/seed/N-terra-wire-7_care_resident-length-preferences_json-postimage.bin',
          size: 55, sha256: '3331bd78c23b39f89d647ac7b4b27f9a3f097230e85ee40e36b9111a9df88dea', role: 'postimage' }],
        originalPubDigest: '513efb75def009c70bcf57102adda74f68cd0430b750a4352ffb8c43f0716c6d',
        digest: '82abee18719da5bebcd9003fa153b47008480705937ceecc82eb6017ebb8aebf'
      }
    },
    {
      family: 'weight', category: 'care_weight_unit_preference', path: WEIGHT_PATH, bytes: WEIGHT_BYTES,
      options: { weightPreferenceEnabled: true },
      expectedRow: {
        sequence: '17', parentDigest: PARENT, root: 'N', path: WEIGHT_PATH,
        operation: 'replace', operationId: `seed-op-N-${WEIGHT_PATH}`,
        beforeVersion: '0', afterVersion: '1', category: 'care_weight_unit_preference', seed: true,
        payloads: [{ path: 'file-payloads/seed/N-terra-wire-7_care_resident-weight-preferences_json-postimage.bin',
          size: 55, sha256: '82471f2a4cb6c45d920c7fc4b6f4c89d233384f49c02ac4dfc766fb92f918951', role: 'postimage' }],
        originalPubDigest: '3416c2fc96d0fd11aa6d6550e26c60b27c588c788c150f6a5f0a00f2980c3352',
        digest: 'a053c0f5b7cb70881d488ca52c07830ed368ad64f6f30ef805bdcf4957301ee7'
      }
    }
  ])('$family seed keeps its frozen legacy row, payload bytes and state shape', ({ family, category, path, bytes, options, expectedRow }) => {
    if (family === 'length') expect(() => lengthPolicy.assertNativePreferenceBytes(bytes)).not.toThrow();
    else expect(() => weightPolicy.assertNativeWeightPreferenceBytes(bytes)).not.toThrow();
    const before = stateWithOldEntries(path);
    const converted = convertSeedFileToLegacy({ root: 'N', path, category, bytes }, SEAL, '17', PARENT,
      before.state, options);

    expect(converted.legacyRow).toEqual(expectedRow);
    expect(Object.keys(converted.legacyRow)).toEqual([
      'sequence', 'parentDigest', 'root', 'path', 'operation', 'operationId', 'beforeVersion',
      'afterVersion', 'category', 'seed', 'payloads', 'originalPubDigest', 'digest'
    ]);
    expect(converted.payloadBuffers).toEqual([{ path: expectedRow.payloads[0].path, bytes, root: 'N' }]);
    expect(converted.payloadBuffers[0].bytes).not.toBe(bytes);
    expect(before.state.get(`N:${path}`)).toEqual({ root: 'N', path, version: '1', preferenceVersion: '1',
      rawSize: '55', bytes, media: null });
    expect(before.state.get(`N:${path}`).bytes).not.toBe(bytes);
    expect(before.state.get('R:unrelated.json')).toBe(before.unrelated);
    expect(before.state.get('R:unrelated.json').bytes).toEqual(Buffer.from('keep'));
    expect(before.state.get(`N:${path}`)).not.toBe(before.existing);
  });

  test.each([
    ['weight decoder default-off', { root: 'N', path: WEIGHT_PATH, category: 'care_weight_unit_preference', bytes: WEIGHT_BYTES }, undefined, 'INVALID_WEIGHT_PREFERENCE_SEED'],
    ['weight decoder explicit false', { root: 'N', path: WEIGHT_PATH, category: 'care_weight_unit_preference', bytes: WEIGHT_BYTES }, { weightPreferenceEnabled: false }, 'INVALID_WEIGHT_PREFERENCE_SEED'],
    ['weight foreign path', { root: 'N', path: LENGTH_PATH, category: 'care_weight_unit_preference', bytes: WEIGHT_BYTES }, { weightPreferenceEnabled: true }, 'INVALID_WEIGHT_PREFERENCE_SEED'],
    ['weight invalid native document', { root: 'N', path: WEIGHT_PATH, category: 'care_weight_unit_preference', bytes: Buffer.from('{"not":"native"}\n') }, { weightPreferenceEnabled: true }, 'INVALID_WEIGHT_PREFERENCE_SEED'],
    ['length foreign path', { root: 'N', path: WEIGHT_PATH, category: 'care_preference', bytes: LENGTH_BYTES }, undefined, 'INVALID_LENGTH_PREFERENCE_SEED'],
    ['length invalid native document', { root: 'N', path: LENGTH_PATH, category: 'care_preference', bytes: Buffer.from('{"not":"native"}\n') }, undefined, 'INVALID_LENGTH_PREFERENCE_SEED']
  ])('%s refuses before changing target or unrelated state', (_name, seed, options, code) => {
    const before = stateWithOldEntries(seed.path);
    const snapshot = snapshotState(before.state);
    expect(() => convertSeedFileToLegacy(seed, SEAL, '17', PARENT, before.state, options))
      .toThrow(expect.objectContaining({ code }));
    expectStateUnchanged(before.state, snapshot);
    expect(before.state.get(`N:${seed.path}`)).toBe(before.existing);
    expect(before.state.get('R:unrelated.json')).toBe(before.unrelated);
  });
});
