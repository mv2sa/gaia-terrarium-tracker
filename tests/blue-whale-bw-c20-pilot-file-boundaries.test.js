'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createPilotFileCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { seedProjection } = require('../tools/blue-whale/bw-c20-durable-admission/file-jsonl');

describe('Pilot file publication privacy, recovery and bounded append evidence', () => {
  let fixture;
  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-boundaries-'));
    fixture = createPilotFileFixture({ root, terrariumId: 'forest-1', historyRows: 128 });
  });
  afterEach(() => fixture.cleanup());

  function reopen() {
    return createPilotFileCohort({ root: fixture.root, roots: fixture.roots, journalRoot: fixture.journalRoot,
      registry: fixture.registry, incarnations: fixture.incarnations });
  }

  function observationPath() {
    return path.join(fixture.roots.N, 'forest-1/observations/2026-10-01-observations.jsonl');
  }

  test('second fixed delta does not reread historical source and replay after reopen reads no source', async () => {
    let cohort = fixture.cohort;
    const record = { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true, resident_notes: 'generated' };
    await cohort.appendObservation({ transactionId: 'first', terrariumId: 'forest-1', record });
    const before = cohort.costs.sourceReads.bytes;
    await cohort.appendObservation({ transactionId: 'second', terrariumId: 'forest-1', record });
    expect(cohort.costs.sourceReads.bytes - before).toBe(1 + 2 * Buffer.byteLength(JSON.stringify(record) + '\n'));
    cohort.close();
    cohort = reopen();
    try {
      const bytes = fs.readFileSync(observationPath());
      const replay = await cohort.appendObservation({ transactionId: 'second', terrariumId: 'forest-1', record });
      expect(replay.replayed).toBe(true);
      expect(cohort.costs.sourceReads.bytes).toBe(0);
      expect(cohort.costs.sourceSeed.bytes).toBe(0);
      expect(fs.readFileSync(observationPath())).toEqual(bytes);
    } finally { cohort.close(); }
  });

  test('EOF patch explicitly supersedes only the prior retained EOF and equals independent v2 projection', async () => {
    const tail = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T14:00:00.000Z', resident_notes: 'retained EOF' }));
    const prefix = Buffer.concat([Buffer.from('\r\nmalformed\n'), tail]);
    fs.writeFileSync(observationPath(), prefix);
    const seed = seedProjection({ sourceBuf: prefix, category: 'observations' });
    const after = fixture.cohort.cursor();
    await fixture.cohort.appendObservation({ transactionId: 'eof-patch', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true } });
    const [pub] = fixture.cohort.readRange({ after, through: fixture.cohort.cursor() });
    expect(pub.projectedOperation.supersedesEof).toBe(seed.state.lastEofFragmentHash);
    const patched = Buffer.concat([seed.completeBytes, Buffer.from(pub.projectedOperation.completeBytes, 'base64'),
      Buffer.from(pub.projectedOperation.eofBytes, 'base64')]);
    const source = fs.readFileSync(observationPath());
    expect(source.subarray(0, prefix.length)).toEqual(prefix);
    expect(patched).toEqual(seedProjection({ sourceBuf: source, category: 'observations' }).projectedBytes);
  });

  test('real crash recovery filters candidate bytes and restores checkpoint before the next append', async () => {
    fixture.cohort.close();
    const record = { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true,
      resident_notes: 'PRIVATE_CANDIDATE_CANARY' };
    const modulePath = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
    const script = `
      const { createPilotFileCohort } = require(${JSON.stringify(modulePath)});
      const cohort = createPilotFileCohort({ roots: ${JSON.stringify(fixture.roots)},
        journalRoot: ${JSON.stringify(fixture.journalRoot)}, registry: ${JSON.stringify(fixture.registry)},
        incarnations: ${JSON.stringify(fixture.incarnations)},
        fault: point => { if (point === 'after-flush-before-committed') process.kill(process.pid, 'SIGKILL'); }
      });
      cohort.appendObservation({ transactionId: 'candidate-crash', terrariumId: 'forest-1',
        record: ${JSON.stringify(record)} }).catch(() => {});
    `;
    expect(spawnSync(process.execPath, ['-e', script]).signal).toBe('SIGKILL');
    const cohort = reopen();
    try {
      const bytes = fs.readFileSync(observationPath());
      await expect(cohort.appendObservation({ transactionId: 'retry', terrariumId: 'forest-1', record })).rejects.toThrow('explicit recovery');
      const [result] = await cohort.recover();
      expect(result.status).toBe('COMMITTED');
      expect(result.publication.projectedBytes).toBe('');
      expect(JSON.stringify(result.publication)).not.toContain('PRIVATE_CANDIDATE_CANARY');
      expect(cohort.costs.recoverySourceReads.bytes).toBeGreaterThan(0);
      expect(fs.readFileSync(observationPath())).toEqual(bytes);
      expect((await cohort.appendObservation({ transactionId: 'candidate-crash', terrariumId: 'forest-1', record })).replayed).toBe(true);
      await cohort.appendObservation({ transactionId: 'next', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T16:00:00.000Z', resident_notes: 'after recovery' } });
      expect(cohort.cursor().sequence).toBe('2');
    } finally { cohort.close(); }
  });

  test('same revision is not an unchanged-preimage proof during profile recovery', async () => {
    let armed = false;
    fixture.cohort.close();
    const cohort = createPilotFileCohort({ roots: fixture.roots, journalRoot: fixture.journalRoot,
      registry: fixture.registry, incarnations: fixture.incarnations,
      fault: point => { if (armed && point === 'before-native') throw new Error('interrupt'); } });
    const file = path.join(fixture.roots.R, 'forest-1', `${fixture.residentArchived}.json`);
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    try {
      armed = true;
      await expect(cohort.putProfile({ transactionId: 'profile-prepared', terrariumId: 'forest-1',
        residentId: fixture.residentArchived, contextEpoch: fixture.registry.contexts['forest-1'],
        expectedRevision: original.revision, profile: { story: 'intended', highlights: [] } })).rejects.toThrow('interrupt');
      fs.writeFileSync(file, JSON.stringify({ ...original, story: 'changed but same revision' }) + '\n');
      const bytes = fs.readFileSync(file);
      expect((await cohort.recover())[0].status).toBe('BLOCKED');
      expect(fs.readFileSync(file)).toEqual(bytes);
    } finally { cohort.close(); }
  });

  test('weight-preference intent residue fails closed as BLOCKED without positive adoption or tip advance', async () => {
    fixture.cohort.close();
    const intentsDir = path.join(fixture.journalRoot, 'intents');
    fs.mkdirSync(intentsDir, { recursive: true });
    const intent = {
      transactionId: 'weight-pref-intent-1',
      kind: 'care_weight_unit_preference_replace',
      root: 'N',
      path: 'forest-1/care/resident-weight-preferences.json',
      sourceIncarnation: fixture.incarnations.N,
      basis: { terrariumId: 'forest-1', residentId: fixture.residentActive },
      body: { context_epoch: fixture.registry.contexts['forest-1'], unit: 'oz' }
    };
    const intentPath = path.join(intentsDir, 'weight-pref-intent-1.json');
    const intentBytes = Buffer.from(JSON.stringify(intent));
    const preferencePath = path.join(fixture.roots.N, 'forest-1', 'care', 'resident-weight-preferences.json');
    expect(fs.existsSync(preferencePath)).toBe(false);
    fs.writeFileSync(intentPath, intentBytes, { mode: 0o600 });
    const cohort = createPilotFileCohort({
      root: fixture.root, roots: fixture.roots, journalRoot: fixture.journalRoot,
      registry: fixture.registry, incarnations: fixture.incarnations,
      careEnabled: true, weightPreferenceEnabled: true
    });
    try {
      const tipBefore = cohort.cursor();
      const results = await cohort.recover();
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        transactionId: 'weight-pref-intent-1',
        status: 'BLOCKED',
        reason: 'invalid-intent-shape-or-path'
      });
      expect(cohort.cursor()).toEqual(tipBefore);
      expect(fs.readFileSync(intentPath)).toEqual(intentBytes);
      expect(fs.existsSync(preferencePath)).toBe(false);
    } finally { cohort.close(); }
  });
});
