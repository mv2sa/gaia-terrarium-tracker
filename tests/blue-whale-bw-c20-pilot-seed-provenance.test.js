'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed, validateTrustedSeedDescriptor, isTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { seedProjection } = require('../tools/blue-whale/bw-c20-durable-admission/file-jsonl');

describe('Root seeds bind actual zero tips and retained initial file bytes', () => {
  let root, db, files, options;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-seed-origin-'));
    db = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId: 'forest-1' });
    files = createPilotFileFixture({ root: path.join(root, 'files'), historyRows: 4, terrariumId: 'forest-1' });
    const dbContext = mintPilotDbContext({ ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry });
    const fileContext = mintPilotFileContext({ cohort: files.cohort, roots: files.roots, registry: files.registry,
      journalRoot: files.journalRoot, incarnations: files.incarnations });
    const stagingRoot = path.join(root, 'seed');
    fs.mkdirSync(stagingRoot, { mode: 0o700 });
    options = { db: db.db, dbContext, fileContext, source: { dbLedger: db.ledger, fileCohort: files.cohort }, stagingRoot };
  });
  afterEach(() => { db.close(); files.cleanup(); fs.rmSync(root, { recursive: true }); });

  test('public syntax validation cannot mint a source seed capability', () => {
    const { seedData, seedRef } = captureTrustedSeed(options);
    const fakeRef = { ...seedRef };
    expect(validateTrustedSeedDescriptor(seedData, fakeRef)).toBe(true);
    expect(isTrustedSeed(fakeRef)).toBe(false);
    expect(isTrustedSeed(seedRef)).toBe(true);
    const copied = JSON.parse(JSON.stringify(seedData));
    copied.tables[0].rows.push(copied.tables[0].rows[0]);
    copied.tables[0].rowCount += 1;
    expect(() => validateTrustedSeedDescriptor(copied)).toThrow();
  });

  test('a committed database mutation cannot be relabelled as a zero-tip seed', () => {
    db.applyDelta(1);
    expect(() => captureTrustedSeed(options)).toThrow('precede database writers');
    expect(db.db.inTransaction).toBe(false);
    expect(fs.existsSync(path.join(options.stagingRoot, 'seed/seed-descriptor.json'))).toBe(false);
  });

  test('a committed file mutation cannot be relabelled as a zero-tip seed', async () => {
    await files.cohort.appendObservation({ transactionId: 'pre-seed-change', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true } });
    expect(() => captureTrustedSeed(options)).toThrow('precede file writers');
    expect(db.db.inTransaction).toBe(false);
  });

  test('initial observation and profile recovery content is retained, not patterns or private marker bytes', () => {
    const observation = path.join(files.roots.N, 'forest-1/observations/2026-10-01-observations.jsonl');
    const raw = Buffer.from('\r\nmalformed\n{"resident_sighted":true,"resident_notes":"PRIVATE_CANDIDATE"}\n{"resident_notes":"kept EOF"}');
    fs.writeFileSync(observation, raw);
    const { seedData } = captureTrustedSeed(options);
    const obs = seedData.projections.find(f => f.category === 'observations');
    expect(Buffer.from(obs.bytes, 'base64')).toEqual(seedProjection({ sourceBuf: raw, category: 'observations' }).projectedBytes);
    expect(Buffer.from(obs.bytes, 'base64').toString('utf8')).not.toContain('PRIVATE_CANDIDATE');
    expect(obs.projection.eofHash).toMatch(/^[0-9a-f]{64}$/);
    expect(seedData.projections.some(f => f.path === 'terrariums.json')).toBe(true);
    const profile = seedData.projections.find(f => f.category === 'profile');
    expect(Buffer.from(profile.bytes, 'base64')).toEqual(fs.readFileSync(path.join(files.roots.R, profile.path)));
    expect(seedData.projections.some(f => f.path.includes('.bw-research-incarnation'))).toBe(false);
    files.cohort.close();
    fs.rmSync(files.roots.N, { recursive: true });
    fs.rmSync(files.roots.R, { recursive: true });
    expect(Buffer.from(profile.bytes, 'base64').length).toBe(profile.size);
  });
});
