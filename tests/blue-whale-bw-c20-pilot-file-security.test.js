'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createPilotFileCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { privateDirectory, payloadPath, readPrivateJson } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');

describe('Pilot file security and recovery serialization', () => {
  let root, fixture;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-file-security-'));
    fixture = createPilotFileFixture({ root: path.join(root, 'fixture'), terrariumId: 'forest-1', historyRows: 2 });
  });
  afterEach(() => { fixture.cleanup(); fs.rmSync(root, { recursive: true }); });

  function reopen() {
    return createPilotFileCohort({ roots: fixture.roots, journalRoot: fixture.journalRoot, registry: fixture.registry,
      incarnations: fixture.incarnations, terrariumId: 'forest-1' });
  }

  test('unsafe existing journal permissions fail without chmod or source mutation', () => {
    fixture.cohort.close();
    fs.chmodSync(fixture.journalRoot, 0o755);
    expect(() => reopen()).toThrow('0700');
    expect(fs.statSync(fixture.journalRoot).mode & 0o777).toBe(0o755);
  });

  test('world-readable publication/state/intent files are not adopted', () => {
    const file = path.join(fixture.journalRoot, 'publications/publications.jsonl');
    fs.writeFileSync(file, '', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    fixture.cohort.close();
    expect(() => reopen()).toThrow('private');
    const intent = path.join(fixture.journalRoot, 'intents/forged.json');
    fs.writeFileSync(intent, '{}', { mode: 0o644 });
    fs.chmodSync(intent, 0o644);
    expect(() => readPrivateJson(intent)).toThrow('private');
  });

  test('symlinked ancestors and payload directories reject before touching the target', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    const link = path.join(root, 'link');
    fs.symlinkSync(outside, link);
    expect(() => privateDirectory(path.join(link, 'journal'), true)).toThrow('Symlink');
    expect(fs.existsSync(path.join(outside, 'journal'))).toBe(false);
    const obs = path.join(fixture.roots.N, 'forest-1/observations');
    fs.renameSync(obs, `${obs}-original`);
    fs.symlinkSync(outside, obs);
    await expect(fixture.cohort.appendObservation({ transactionId: 'unsafe-path', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_notes: 'generated' } })).rejects.toThrow('Symlink');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(() => payloadPath(fixture.roots.N, '../escape.json')).toThrow();
  });

  test('recovery queued during append cannot publish a duplicate transaction', async () => {
    const before = fixture.cohort.cursor();
    const append = fixture.cohort.appendObservation({ transactionId: 'append-and-recover', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true } });
    const recovery = fixture.cohort.recover();
    const [result, recovered] = await Promise.all([append, recovery]);
    expect(result.status).toBe('COMMITTED');
    expect(recovered).toEqual([]);
    expect(fixture.cohort.cursor().sequence).toBe('1');
    expect(fixture.cohort.readRange({ after: before, through: fixture.cohort.cursor() })).toHaveLength(1);
    fixture.cohort.close();
    const cohort = reopen();
    try { expect(cohort.cursor().sequence).toBe('1'); } finally { cohort.close(); }
  });

  test.each(['deleted', 'rolled-back'])('%s publication history blocks reopen before replay or source writes', async damage => {
    const record = { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true };
    await fixture.cohort.appendObservation({ transactionId: 'history-one', terrariumId: 'forest-1', record });
    const log = path.join(fixture.journalRoot, 'publications/publications.jsonl');
    const first = fs.readFileSync(log);
    await fixture.cohort.appendObservation({ transactionId: 'history-two', terrariumId: 'forest-1', record });
    const source = path.join(fixture.roots.N, 'forest-1/observations/2026-10-01-observations.jsonl');
    const before = fs.readFileSync(source);
    fixture.cohort.close();
    if (damage === 'deleted') fs.unlinkSync(log); else fs.writeFileSync(log, first);
    expect(() => reopen()).toThrow(/Missing publication history|rolled back|ahead/);
    expect(fs.readFileSync(source)).toEqual(before);
  });

  test('whole-journal deletion refuses to reseed previously bound roots', async () => {
    await fixture.cohort.appendObservation({ transactionId: 'whole-journal-history', terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true } });
    const source = path.join(fixture.roots.N, 'forest-1/observations/2026-10-01-observations.jsonl');
    const before = fs.readFileSync(source);
    fixture.cohort.close();
    fs.rmSync(fixture.journalRoot, { recursive: true });
    expect(() => reopen()).toThrow('Previously bound roots');
    expect(fs.readFileSync(source)).toEqual(before);
  });
});
