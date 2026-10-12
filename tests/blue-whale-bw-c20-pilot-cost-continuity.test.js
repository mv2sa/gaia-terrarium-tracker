'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBareCostFixture, createCoupledCostFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const { executeVariantStream, spawnChildWorker, extractVariantMetrics } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');

describe('Pilot cost streams retain their generated sources across real worker windows', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-cost-continuity-')); });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test.each(['bare', 'coupled'])('%s fresh idle reopens the changed source without recreating DB or files', async variant => {
    const fixtureRoot = path.join(root, 'fixture');
    const make = variant === 'bare' ? createBareCostFixture : createCoupledCostFixture;
    const fixture = make({ scratchRoot: fixtureRoot, scale: 8 });
    const initialCount = fixture.db.prepare('SELECT count(*) AS count FROM sensor_events').get().count;
    const dbInode = fs.statSync(fixture.dbPath).ino;
    const initialDigest = fixture.publicSeedDigest;
    fixture.close();
    const stream = await executeVariantStream({ variant, condition: 'fresh', cellRoot: path.join(root, 'output'),
      fixtureRoot, scale: 8, terrariumId: 'forest-1', dependencies: {}, runWorkerFn: spawnChildWorker });
    expect(stream.lifecycle.distinctPids).toBe(true);
    expect(stream.warmupResult.stateEvidence.before).toBe(initialDigest);
    expect(stream.writeResult.stateEvidence.before).toBe(stream.warmupResult.stateEvidence.postWarmup);
    expect(stream.writeResult.stateEvidence.after).not.toBe(initialDigest);
    expect(stream.idleResult.stateEvidence.before).toBe(stream.writeResult.stateEvidence.after);
    expect(stream.idleResult.stateEvidence.after).toBe(stream.writeResult.stateEvidence.after);
    expect(stream.idleResult.stateEvidence.idleUnchanged).toBe(true);
    expect(stream.idleResult.records.deltaOperations).toBe(0);
    expect(stream.idleResult.records.witnessBytesRead).toBe(0);
    const reopened = make({ scratchRoot: fixtureRoot, scale: 8, openExisting: true });
    try {
      expect(fs.statSync(reopened.dbPath).ino).toBe(dbInode);
      expect(reopened.db.prepare('SELECT count(*) AS count FROM sensor_events').get().count).toBe(initialCount + 64);
      expect(reopened.publicSeedDigest).toBe(stream.writeResult.stateEvidence.after);
      if (variant === 'coupled') {
        expect(reopened.ledger.cursor().sequence).toBe('4');
        expect(reopened.cohort.cursor().sequence).toBe('4');
        expect(stream.idleResult.phases.find(p => p.phase === 'startup-openhealth').metadata.sourceSeedBytes).toBe(0);
      }
    } finally { reopened.close(); }
  });

  test('missing phase measurements remain null, not a zero-cost idle or witness pass', () => {
    const metrics = extractVariantMetrics({ variant: 'coupled', phases: [{ phase: 'witness-read', durationMs: 1 }] }, 'coupled_native_write');
    expect(metrics.writeWindow.wallDurationMs).toBeNull();
    expect(metrics.writeWindow.logicalBytes).toBeNull();
    expect(metrics.witnessRead.logicalBytes).toBeNull();
    expect(metrics.idleWindow.logicalBytes).toBeNull();
  });
});
