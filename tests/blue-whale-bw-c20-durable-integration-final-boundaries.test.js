'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createStrictCoreFixture } = require('./helpers/bw-c20-durable-integration-core-fixture');
const { freezeSourceOracle, verifyRestorationAgainstOracle, isVerifiedOracleResult } = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
const { runAllIntegrationProof } = require('../tools/blue-whale/bw-c20-durable-admission/runner');
const { validateScratchRootPath } = require('../tools/blue-whale/bw-c20-durable-admission/run');

describe('final targeted review boundaries', () => {
  let root, fixture;
  beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-final-boundary-')); fixture = await createStrictCoreFixture({ root }); });
  afterEach(() => { fixture.close(); fs.rmSync(root, { recursive: true }); });
  const pin = seal => freezeSourceOracle({ dbPath: fixture.database.dbPath, roots: fixture.files.roots, registry: fixture.files.registry, seal });
  test('oracle origin cannot be forged, rebound to another seal or modified after observation', async () => {
    const sealed = await fixture.seal({ freezeOracle: pin });
    const snapshot = sealed.oracleSnapshot;
    snapshot.materialize();
    const capture = await fixture.capture({ seal: sealed.seal });
    const record = fixture.makeRecord({ seal: sealed.seal, capture });
    const target = path.join(root, 'restored'); fixture.reconstruct({ publicationRecord: record, capture, freshTarget: target });
    const verification = verifyRestorationAgainstOracle({ oracleSnapshot: snapshot, restoredTarget: target, engine: 'restic', capture });
    expect(isVerifiedOracleResult({ restic: verification }, sealed.seal, capture)).toBe(true);
    expect(isVerifiedOracleResult({ borg: verification }, sealed.seal, capture)).toBe(false);
    expect(isVerifiedOracleResult({ restic: { ...verification } }, sealed.seal, capture)).toBe(false);
    snapshot.seal = { ...snapshot.seal, fixture_id: 'rebound-source' };
    expect(() => verifyRestorationAgainstOracle({ oracleSnapshot: snapshot, restoredTarget: target })).toThrow(/rebound/);
  });
  test('invalid baseline validation result is rejected instead of treated as truthy', async () => {
    const tid = fixture.files.registry.terrariums[0].id;
    const file = path.join(fixture.files.roots.N, tid, 'enclosure_baseline.json');
    fixture.files.publisher.prepare({ operationId: 'bad-baseline', writerId: 'native-baseline', root: 'N', path: `${tid}/enclosure_baseline.json`,
      category: 'baseline', operation: 'replace', beforeVersion: '1', afterVersion: '2', expectedBytes: Buffer.from('{}'),
      basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: fixture.files.registry.contexts[tid] } });
    await fixture.files.publisher.commit('bad-baseline', () => fs.writeFileSync(file, '{}'));
    await expect(fixture.seal()).rejects.toThrow(/Baseline authority is invalid/);
  });
  test('empty engine/scale scopes and any pre-existing allocation reject before mutation', async () => {
    const fresh = path.join(root, 'not-created');
    await expect(runAllIntegrationProof({ scales: [], engines: ['restic'], scratchRoot: fresh })).rejects.toThrow(/nonempty/);
    await expect(runAllIntegrationProof({ scales: [1], engines: [], scratchRoot: fresh })).rejects.toThrow(/nonempty/);
    expect(fs.existsSync(fresh)).toBe(false);
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'separate-checkout'));
    try { expect(() => validateScratchRootPath(path.join(root, 'files'))).toThrow(/already exists/); }
    finally { cwd.mockRestore(); }
    await expect(runAllIntegrationProof({ scales: [1], engines: ['restic'], scratchRoot: root })).rejects.toThrow(/Existing root/);
  });
});
