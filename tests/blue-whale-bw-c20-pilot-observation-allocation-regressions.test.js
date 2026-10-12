'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { runPhase1 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const { bootstrapBirthComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { getPendingBirth, validateBirthCustody } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

describe('Observation birth concurrency and serialization regressions', () => {
  let root, config, opened, fixture;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-birth-regression-'));
    fs.chmodSync(root, 0o700);
  });
  afterEach(() => {
    opened?.close();
    fixture?.cleanup();
    opened = null;
    fixture = null;
    fs.rmSync(root, { recursive: true });
  });

  async function boot() {
    config = { birth: true, terrariumId: 'forest-1', authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging') };
    const first = await runPhase1(config);
    opened = await bootstrapBirthComponent({ authorityRoot: config.authorityRoot, trustedPin: first.trustedPin,
      expectedTerrariumId: config.terrariumId });
    return opened;
  }

  test('simultaneous first writes create one birth and both append normally', async () => {
    const b = await boot();
    const cohort = b.source.fileCohort;
    const before = cohort.cursor();
    const blocker = cohort.appendObservation({ transactionId: 'existing-day-first', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00Z', resident_notes: 'existing' } });
    const a = cohort.appendObservation({ transactionId: 'day-two-a', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-02T12:00:00Z', resident_notes: 'a' } });
    const second = cohort.appendObservation({ transactionId: 'day-two-b', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-02T12:01:00Z', resident_notes: 'b' } });
    const results = await Promise.all([blocker, a, second]);
    expect(results.every(result => result.status === 'COMMITTED')).toBe(true);
    expect(getPendingBirth(b.authority)).toBeNull();
    expect(validateBirthCustody(b.authority).births).toHaveLength(1);
    const file = path.join(b.state.roots.N, 'forest-1/observations/2026-10-02-observations.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines.map(line => line.resident_notes)).toEqual(['a', 'b']);
    expect(cohort.cursor().sequence).toBe(String(BigInt(before.sequence) + 3n));
    expect(fs.statSync(file).nlink).toBe(2);
  });

  test.each(['unbound', 'birth-enabled'])('JSON values and own __proto__ survive the %s snapshot', async mode => {
    let cohort, directory;
    if (mode === 'birth-enabled') {
      const b = await boot();
      cohort = b.source.fileCohort;
      directory = b.state.roots.N;
    } else {
      fixture = createPilotFileFixture({ root: path.join(root, 'unbound'), terrariumId: 'forest-1', historyRows: 3 });
      cohort = fixture.cohort;
      directory = fixture.roots.N;
    }
    const record = JSON.parse('{"timestamp":"2026-10-02T12:00:00Z","__proto__":{"x":1},"extra":{"inner":{"value":"original"}}}');
    record.seen_at = new Date('2026-10-01T10:59:00.000Z');
    const expected = JSON.parse(JSON.stringify(record));
    const operation = cohort.appendObservation({ transactionId: `serialization-${mode}`, terrariumId: 'forest-1', record });
    record.extra.inner.value = 'changed';
    await operation;
    const file = path.join(directory, 'forest-1/observations/2026-10-02-observations.jsonl');
    expect(JSON.parse(fs.readFileSync(file, 'utf8').trim())).toEqual(expected);
  });

  test('foreign operation registries cannot manufacture birth authority', async () => {
    const foreign = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-operation').createObservationOperationRegistry();
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    await foreign.execute({ cohort: {}, transactionId: 'forged', events: {} }, operation => {
      expect(() => authority.executeObservationBirthPhase(operation))
        .toThrow(expect.objectContaining({ code: 'FORGED_OBSERVATION_OPERATION_CAPABILITY' }));
    });
    expect(Object.getOwnPropertyDescriptor(authority, 'birthBridge')).toBeUndefined();
    expect(authority.mintObservationOperation).toBeUndefined();
  });

  test('caller protocol overrides refuse while the real canonical observation lock is held', async () => {
    const b = await boot();
    const dir = path.join(b.state.roots.N, 'forest-1', 'observations');
    const file = '2026-10-02-observations.jsonl';
    const source = path.join(dir, file);
    const alternate = path.join(root, 'alternate-lock');
    const before = b.source.fileCohort.cursor();
    await require('../lib/observation-lock').withObservationLock(dir, file, async () => {
      for (const lockOptions of [{ lockDir: alternate }, { fsImpl: {} }, { nowMs: () => 0 },
        { staleMs: 0 }, { isOwnerAlive: () => false }, { sleep: () => Promise.resolve() }]) {
        await expect(b.source.fileCohort.appendObservation({ transactionId: 'forbidden-lock-override',
          terrariumId: 'forest-1', record: { timestamp: '2026-10-02T12:00:00Z' }, lockOptions }))
          .rejects.toThrow('Unsupported native observation lock override');
        expect(getPendingBirth(b.authority)).toBeNull();
        expect(fs.existsSync(source)).toBe(false);
        expect(fs.existsSync(alternate)).toBe(false);
        expect(b.source.fileCohort.cursor()).toEqual(before);
        expect(fs.readdirSync(path.join(b.state.journalRoot, 'intents'))).toEqual([]);
      }
    });
  });
});
