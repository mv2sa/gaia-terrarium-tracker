'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCaretakerNoteService, validDate } = require('../lib/services/caretaker-note');
const { createSourceLogs } = require('../lib/timeline-source-logs');
const { createObservationsService } = require('../lib/services/observations');

const observations = createObservationsService({ path, fs, pathInsideDir: (file, dir) => path.dirname(file) === dir });

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-n-dates-'));
  roots.push(root);
  const obsDir = path.join(root, 'observations');
  fs.mkdirSync(obsDir, { recursive: true });
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const service = createCaretakerNoteService({
    fs,
    // Deliberately permissive path check to exercise the note service independently.
    observationJsonlPath: (dir, date) => /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
      ? path.join(dir, `${date}-observations.jsonl`)
      : null,
    dateFactory: () => new Date('2026-08-15T12:00:00.000Z'),
    logger
  });
  const logs = createSourceLogs({
    fs,
    path,
    openOriginal: { open: jest.fn() },
    limits: { maxLineBytes: 1024 * 1024 }
  });
  return { root, obsDir, tPaths: { observationsDir: obsDir }, service, logs };
}

describe('MS-64 strict Gregorian civil-date enforcement across caretaker notes and Timeline logs', () => {
  const impossibleDates = [
    '2026-02-30',
    '2024-02-30',
    '2025-02-29',
    '2100-02-29',
    '2026-04-31',
    '2026-06-31',
    '2026-09-31',
    '2026-11-31',
    '2026-00-10',
    '2026-13-01',
    '2026-01-00',
    '0000-01-01',
    '0000-02-29',
    '',
    '2026-2-9',
    ' 2026-01-01',
    '2026-01-01 '
  ];

  const validDates = [
    '2024-02-29',
    '2000-02-29',
    '2026-02-28',
    '2026-01-01',
    '2026-12-31',
    '0001-01-01',
    '9999-12-31'
  ];

  test.each(impossibleDates)('rejects impossible date %p for caretaker GET/POST without writing files, and excludes it from Timeline logName', async badDate => {
    const { obsDir, tPaths, service, logs } = makeWorkspace();

    expect(validDate(badDate)).toBe(false);
    expect(logs.logName(`${badDate}-observations.jsonl`)).toBe(false);
    expect(observations.observationJsonlPath(obsDir, badDate)).toBeNull();

    const readRes = service.getNote(tPaths, badDate);
    expect(readRes.status).toBe(400);

    const writeRes = await service.saveNote(tPaths, { date: badDate, note: 'Should not persist' });
    expect(writeRes.status).toBe(400);

    expect(fs.readdirSync(obsDir)).toEqual([]);
  });

  test.each(validDates)('accepts real Gregorian date %s consistently in caretaker notes and Timeline logName', async goodDate => {
    const { obsDir, tPaths, service, logs } = makeWorkspace();

    expect(validDate(goodDate)).toBe(true);
    expect(logs.logName(`${goodDate}-observations.jsonl`)).toBe(true);
    expect(observations.observationJsonlPath(obsDir, goodDate)).toBe(path.join(obsDir, `${goodDate}-observations.jsonl`));

    const saved = await service.saveNote(tPaths, { date: goodDate, note: `Note on ${goodDate}` });
    expect(saved.status).toBeUndefined();
    expect(saved.body.success).toBe(true);

    const readBack = service.getNote(tPaths, goodDate);
    expect(readBack.status).toBeUndefined();
    expect(readBack.body.note).toBe(`Note on ${goodDate}`);
    expect(fs.readdirSync(obsDir).filter(name => !name.startsWith('.'))).toEqual([`${goodDate}-observations.jsonl`]);
  });

  test('non-string date inputs are rejected without throwing', async () => {
    const { obsDir, tPaths, service, logs } = makeWorkspace();
    for (const bad of [null, undefined, 20260101, {}, ['2026-01-01']]) {
      expect(validDate(bad)).toBe(false);
      expect(logs.logName(bad)).toBe(false);
      expect(service.getNote(tPaths, bad).status).toBe(400);
      expect((await service.saveNote(tPaths, { date: bad, note: 'nope' })).status).toBe(400);
    }
    expect(fs.readdirSync(obsDir)).toEqual([]);
  });
});
