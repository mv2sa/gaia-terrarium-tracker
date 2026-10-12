'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');
const { createFileFixtureFactory } = require('../tools/blue-whale/bw-c20-durable-admission/file-fixtures');
const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const { prepareCandidate, sealCandidate, captureCandidate, makeCandidateRecord, verifyCandidate, publishCandidate } = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { reconstructFromArtifacts } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const { sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

describe('parent strict integrated artifact obligations', () => {
  let root, database, files, barrier, binding, capture, record;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-strict-core-'));
    database = createDbFixture({ scratchRoot: path.join(root, 'authority'), scale: 16 });
    const scopes = database.db.prepare('SELECT DISTINCT terrarium_id FROM sensor_producers').all().map(row => row.terrarium_id);
    files = createFileFixtureFactory({ root: path.join(root, 'files'), terrariumIds: [...scopes, 'unusual_zone-7'] });
    await files.seedAllCategories();
    barrier = createBarrier({ registeredWriters: ['sensor-authority'] });
    binding = { fixtureId: 'strict-unit-fixture', registry: files.registry, authorityTerrariums: scopes,
      incarnations: { ...files.incarnations, A: database.recorder.cursor().incarnation }, epochSha256: sha256Hex('unit-epoch') };
    const inventory = files.publisher.catalog().map(pub => ({ root: pub.root, entity: pub.path, version: pub.afterVersion,
      owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId }));
    const candidate = prepareCandidate({ fixtureBinding: binding, dbRecorder: database.recorder, filePublisher: files.publisher });
    const { seal } = await sealCandidate({ candidate, barrier, dbRecorder: database.recorder, filePublisher: files.publisher,
      resolvedInventory: inventory, dependencyIndex: [], sealRoot: path.join(root, 'seals'), freezeOracle: () => ({ pinOnly: true }) });
    capture = await captureCandidate({ seal, dbRecorder: database.recorder, filePublisher: files.publisher,
      stagingRoot: path.join(root, 'stage'), rawDb: database.db });
    // Selection placeholders test candidate artifact mechanics only, NOT native qualification.
    record = makeCandidateRecord({ seal, capture, dbRecorder: database.recorder, transportReadbacks: { receipts: [
      { engine: 'restic', app: { native_id: '1'.repeat(64) }, media: { native_id: '2'.repeat(64) }, readback_sha256: '3'.repeat(64) }
    ] } });
  });
  afterEach(() => { files?.publisher.close(); database?.close(); fs.rmSync(root, { recursive: true }); });
  const reconstruct = target => reconstructFromArtifacts({ publicationRecord: record,
    restoredAppArtifacts: capture.appViewDir, restoredMediaArtifacts: capture.mediaViewDir, freshTarget: target });

  test('strict complete candidate restores all 41 tables and every sealed file without a source parameter', () => {
    const result = reconstruct(path.join(root, 'restored'));
    expect(result.tablesReconstructed).toBe(41);
    expect(result.filesReconstructed).toBe(files.publisher.catalog().length);
    expect(result.verificationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(record.verification_scope.new_payload_readback).toBe('candidate');
  });
  test('missing seed or corrupt referenced payload fails before any destination write', () => {
    fs.unlinkSync(path.join(capture.appViewDir, 'dla/seed/sensor_events.jsonl'));
    const target = path.join(root, 'must-not-exist');
    expect(() => reconstruct(target)).toThrow();
    expect(fs.existsSync(target)).toBe(false);
  });
  test('unexpected restored files and terminal witness gaps are rejected, not silently skipped', () => {
    fs.writeFileSync(path.join(capture.appViewDir, 'unexpected.bin'), 'unmanifested', { mode: 0o600 });
    expect(() => reconstruct(path.join(root, 'must-not-exist'))).toThrow(/Unexpected/);
    fs.unlinkSync(path.join(capture.appViewDir, 'unexpected.bin'));
    const shard = path.join(capture.appViewDir, capture.manifest.file_shards[0].path);
    fs.writeFileSync(shard, '', { mode: 0o600 });
    expect(() => reconstruct(path.join(root, 'also-must-not-exist'))).toThrow();
  });
  test('self-shaped verification and fake or missing native evidence cannot advance CURRENT', () => {
    const publicationRoot = path.join(root, 'publication');
    expect(() => publishCandidate({ publicationRoot, verifiedCandidate: { seal: capture.seal, verificationToken: 'forged' }, ownerToken: 'unit-owner' })).toThrow();
    expect(() => verifyCandidate({ seal: capture.seal, capture, dbRecorder: database.recorder,
      transportReadbacks: { receipts: [] }, oracleVerification: { matched: true }, requiredEngines: ['restic'] })).toThrow();
    expect(fs.existsSync(path.join(publicationRoot, 'CURRENT.json'))).toBe(false);
  });
  test('all-present wrong dependency version or owner cannot be sealed', async () => {
    const inventory = files.publisher.catalog().map(pub => ({ root: pub.root, entity: pub.path, version: pub.afterVersion,
      owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId }));
    const media = inventory.find(entry => entry.root === 'T');
    const candidate = prepareCandidate({ fixtureBinding: binding, dbRecorder: database.recorder, filePublisher: files.publisher });
    await expect(sealCandidate({ candidate, barrier, dbRecorder: database.recorder, filePublisher: files.publisher,
      resolvedInventory: inventory, dependencyIndex: [{ ...media, version: 'wrong-version' }],
      sealRoot: path.join(root, 'seals'), freezeOracle: () => ({ pinOnly: true }) })).rejects.toThrow(/Dependency/);
    await expect(sealCandidate({ candidate, barrier, dbRecorder: database.recorder, filePublisher: files.publisher,
      resolvedInventory: inventory, dependencyIndex: [{ ...media, owner_terrarium: files.registry.terrariums[1].id }],
      sealRoot: path.join(root, 'seals'), freezeOracle: () => ({ pinOnly: true }) })).rejects.toThrow(/Dependency/);
  });
  test('real registry/catalog cannot conceal foreign authority scope or a committed stale baseline basis', async () => {
    const inventory = () => files.publisher.catalog().map(pub => ({ root: pub.root, entity: pub.path, version: pub.afterVersion,
      owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId }));
    const seal = () => sealCandidate({ candidate: prepareCandidate({ fixtureBinding: binding, dbRecorder: database.recorder, filePublisher: files.publisher }),
      barrier, dbRecorder: database.recorder, filePublisher: files.publisher, resolvedInventory: inventory(), dependencyIndex: [],
      sealRoot: path.join(root, 'seals'), freezeOracle: () => ({ pinOnly: true }) });
    const originalScopes = binding.authorityTerrariums;
    binding.authorityTerrariums = [...originalScopes, 'foreign-authority-zone'];
    await expect(seal()).rejects.toThrow(/Authority terrarium/);
    binding.authorityTerrariums = originalScopes;
    const tid = files.registry.terrariums[0].id;
    files.publisher.prepare({ operationId: 'stale-basis', writerId: 'native-config', root: 'N', path: `${tid}/config.json`, category: 'config',
      operation: 'replace', beforeVersion: '1', afterVersion: '2', expectedBytes: Buffer.from('{}'),
      basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: 'stale-but-nonempty' } });
    await files.publisher.commit('stale-basis', () => {});
    await expect(seal()).rejects.toThrow(/stale context/);
  });
});
