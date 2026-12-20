'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { createResidentNotesRouter } = require('../routes/resident-notes');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createCaretakerNoteService } = require('../lib/services/caretaker-note');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-integration-'));
  roots.push(dir);
  return dir;
}

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function buildHarness() {
  const root = tempDir();
  const obsDir = path.join(root, 'observations');
  fs.mkdirSync(obsDir, { recursive: true });

  const p = {
    terrariumId: 'habitat-1',
    notesDir: root,
    observationsDir: obsDir,
    baselineJsonFile: path.join(root, 'enclosure_baseline.json')
  };

  const authority = {
    schema_version: 1,
    installation_timezone: 'UTC',
    residents: [
      { id: 'res-a', name: 'Resident A', species: 'Example', active: true },
      { id: 'res-b', name: 'Resident B', species: 'Example', active: true }
    ],
    primary_resident_id: 'res-a',
    periods: [
      { resident_id: 'res-a', start_at: '2026-01-01T00:00:00Z', end_at: null },
      { resident_id: 'res-b', start_at: '2026-01-01T00:00:00Z', end_at: null }
    ],
    provenance: { source: 'test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));

  const lifecycle = createResidentLifecycleService({ fs });
  const service = createResidentNotesService({
    fs,
    path,
    crypto,
    now: () => new Date('2026-08-15T12:00:00.000Z'),
    loadAuthority: lifecycle.load,
    assertRepairClearLocked: () => Promise.resolve(),
    resolveScope: (_req, terrarium) => {
      if (terrarium !== 'habitat-1') {
        const err = new Error('NOTE_TERRARIUM_NOT_FOUND');
        err.code = 'NOTE_TERRARIUM_NOT_FOUND';
        err.status = 404;
        throw err;
      }
      return p;
    },
    authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false,
    installationTimezone: 'UTC',
    withDemoFence: (_p, work) => work()
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tPaths = p;
    next();
  });
  app.use(createResidentNotesRouter({ service }));

  const caretakerService = createCaretakerNoteService({
    fs,
    observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
    dateFactory: () => new Date('2026-08-15T12:00:00.000Z'),
    logger: { error: jest.fn() }
  });

  return { root, obsDir, p, authority, service, app, caretakerService };
}

describe('resident-notes integration', () => {
  test('two clients with matching enclosure and resident IDs cannot transfer a draft to a replacement authority', async () => {
    const h = buildHarness();
    const first = request(h.app), second = request(h.app);
    const date = '2026-08-01', query = '?terrarium=habitat-1&resident_id=res-a';
    const notes = `/api/resident-notes${query}`, revisions = `/api/resident-notes/${id(1)}/revisions${query}`;
    const savedEpoch = (await first.get(notes)).body.context_epoch;
    const create = { operation_id: id(1), context_epoch: savedEpoch, date, note: 'Original' };
    const edit = { operation_id: id(2), context_epoch: savedEpoch, note: 'Committed revision' };
    expect((await first.post(notes).send(create)).status).toBe(201);
    expect((await first.post(revisions).send(edit)).status).toBe(201);

    // Same registered path, resident ID and eligible day, different authority. Keep the
    // chain so a stale edit would otherwise pass even the target checks.
    h.authority.residents[0].name = 'Replacement';
    h.authority.context_epoch = contextEpoch(h.authority);
    fs.writeFileSync(h.p.baselineJsonFile, JSON.stringify(h.authority));
    const live = (await second.get(notes)).body.context_epoch;
    expect(live).not.toBe(savedEpoch);
    const changed = await second.post(revisions).send({ ...edit, context_epoch: live, operation_id: id(8), note: 'Replacement text' });
    expect(changed.status).toBe(201);
    const file = path.join(h.obsDir, `${date}-observations.jsonl`);
    const before = fs.readFileSync(file);
    for (const [url, body] of [[notes, create], [revisions, edit]]) {
      const stale = { ...body, operation_id: crypto.randomUUID(), note: 'Private draft' };
      const rejected = await first.post(url).send(stale);
      expect(rejected.status).toBe(409);
      expect(rejected.body).toMatchObject({ code: 'NOTE_EPOCH_CONFLICT', retryable: false });
      expect(rejected.text).not.toContain('Private draft');
      delete stale.context_epoch;
      expect((await first.post(url).send(stale)).status).toBe(409);
      const replay = await first.post(url).send(body);
      expect(replay.status).toBe(200);
      expect(replay.body).toMatchObject({ note: body.note, revision_id: body.operation_id, revisions: [{ note: body.note }] });
      expect(replay.text).not.toContain('Replacement text');
      expect((await second.post(url).send({ ...body, context_epoch: live })).body.code).toBe('NOTE_OPERATION_CONFLICT');
    }
    expect(fs.readFileSync(file)).toEqual(before);
    const fresh = await second.post(notes).send({ ...create, operation_id: id(3), context_epoch: live, note: 'New draft' });
    expect(fresh.status).toBe(201);
    expect((await second.get(notes)).text).not.toContain('Private draft');
    h.authority.residents = h.authority.residents.filter(row => row.id !== 'res-a');
    h.authority.periods = h.authority.periods.filter(row => row.resident_id !== 'res-a');
    h.authority.primary_resident_id = 'res-b';
    h.authority.context_epoch = contextEpoch(h.authority);
    fs.writeFileSync(h.p.baselineJsonFile, JSON.stringify(h.authority));
    const removed = fs.readFileSync(file);
    for (const [url, body] of [[notes, create], [revisions, edit]]) {
      const replay = await first.post(url).send(body);
      expect(replay.status).toBe(200);
      expect(replay.body.revisions).toHaveLength(1);
      expect(replay.text).not.toContain('Replacement text');
      const newWrite = { ...body, operation_id: crypto.randomUUID() };
      expect((await first.post(url).send(newWrite)).body.code).toBe('NOTE_EPOCH_CONFLICT');
      expect((await first.post(url).send({ ...newWrite, context_epoch: h.authority.context_epoch })).body.code).toBe('NOTE_RESIDENT_NOT_FOUND');
    }
    expect(fs.readFileSync(file)).toEqual(removed);
  }, 15000);

  describe('Byte preservation across appends', () => {
    test('preserves pre-existing lines byte-for-byte and repairs unterminated last line', async () => {
      const h = buildHarness();
      const date = '2026-08-01';
      const dayFilePath = path.join(h.obsDir, `${date}-observations.jsonl`);

      // Construct file with mixed lines:
      // 1. caretaker_note
      // 2. photo row
      // 3. blank line
      // 4. malformed JSON
      // 5. invalid UTF-8 bytes
      // 6. unterminated last line (no trailing newline)
      const part1 = Buffer.from(JSON.stringify({ type: 'caretaker_note', note: 'General note 1' }) + '\n');
      const part2 = Buffer.from(JSON.stringify({ type: 'photo', file: 'photo1.jpg' }) + '\n');
      const part3 = Buffer.from('   \n');
      const part4 = Buffer.from('{"malformed": json without closing\n');
      const part5 = Buffer.concat([Buffer.from('{"invalid_utf8":"'), Buffer.from([0xff, 0xfe, 0xfd]), Buffer.from('"}\n')]);
      const part6 = Buffer.from('unterminated last line without newline');

      const initialRawBuffer = Buffer.concat([part1, part2, part3, part4, part5, part6]);
      fs.writeFileSync(dayFilePath, initialRawBuffer);

      // Append a resident note via service
      const res = await request(h.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-a')
        .send({
          operation_id: id(1),
          context_epoch: h.authority.context_epoch,
          date,
          note: 'First resident note'
        });

      expect(res.status).toBe(201);

      // Read raw buffer from disk after append
      const updatedRawBuffer = fs.readFileSync(dayFilePath);

      // 1. Every byte of initialRawBuffer is preserved exactly at the beginning of the file
      expect(updatedRawBuffer.subarray(0, initialRawBuffer.length)).toEqual(initialRawBuffer);

      // 2. Because part6 did not end with \n, a single \n separator was prepended before the new line
      const appendedPart = updatedRawBuffer.subarray(initialRawBuffer.length);
      expect(appendedPart[0]).toBe(10); // '\n' separator

      const appendedText = appendedPart.subarray(1).toString('utf8');
      expect(appendedText.endsWith('\n')).toBe(true);
      const parsedNewRow = JSON.parse(appendedText.trim());
      expect(parsedNewRow.note_id).toBe(id(1));
      expect(parsedNewRow.note).toBe('First resident note');

      // Now append a second note when file DOES end with \n
      const secondBufferBefore = fs.readFileSync(dayFilePath);
      const res2 = await request(h.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-a')
        .send({
          operation_id: id(2),
          context_epoch: h.authority.context_epoch,
          date,
          note: 'Second resident note'
        });
      expect(res2.status).toBe(201);

      const secondBufferAfter = fs.readFileSync(dayFilePath);
      // All bytes prior to second append are untouched
      expect(secondBufferAfter.subarray(0, secondBufferBefore.length)).toEqual(secondBufferBefore);
      // No extra blank line separator was added because it already ended with \n
      const secondAppended = secondBufferAfter.subarray(secondBufferBefore.length).toString('utf8');
      expect(secondAppended.startsWith('\n')).toBe(false);
      expect(secondAppended.endsWith('\n')).toBe(true);
    }, 15000);
  });

  describe('Isolation: caretaker notes and multiple resident notes', () => {
    test('GET /api/caretaker-note returns general note when resident notes follow it', async () => {
      const h = buildHarness();
      const date = '2026-08-01';

      // 1. Save general caretaker note
      await h.caretakerService.saveNote(h.p, { date, note: 'General note for the day' });

      // 2. Append notes for res-a and res-b
      await request(h.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-a')
        .send({ operation_id: id(1), context_epoch: h.authority.context_epoch, date, note: 'Note for resident A' });

      await request(h.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-b')
        .send({ operation_id: id(2), context_epoch: h.authority.context_epoch, date, note: 'Note for resident B' });

      // 3. Existing caretaker-note service still returns the general caretaker note!
      const caretakerRes = h.caretakerService.getNote(h.p, date);
      expect(caretakerRes.body.note).toBe('General note for the day');

      // 4. Resident notes for res-a only show res-a
      const resAList = await request(h.app).get('/api/resident-notes?terrarium=habitat-1&resident_id=res-a');
      expect(resAList.body.items).toHaveLength(1);
      expect(resAList.body.items[0].note).toBe('Note for resident A');

      // 5. Resident notes for res-b only show res-b
      const resBList = await request(h.app).get('/api/resident-notes?terrarium=habitat-1&resident_id=res-b');
      expect(resBList.body.items).toHaveLength(1);
      expect(resBList.body.items[0].note).toBe('Note for resident B');

      // 6. Date view shows both notes on the same date with resident_id
      const dateView = await request(h.app).get(`/api/resident-notes?terrarium=habitat-1&date=${date}`);
      expect(dateView.body.items).toHaveLength(2);
      expect(dateView.body.items.map(i => i.resident_id).sort()).toEqual(['res-a', 'res-b']);
    }, 15000);
  });

  describe('Scope validation and errors', () => {
    test('both resident_id and date query parameters return 400', async () => {
      const h = buildHarness();
      const res = await request(h.app).get('/api/resident-notes?terrarium=habitat-1&resident_id=res-a&date=2026-08-01');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('NOTE_SCOPE_INVALID');
    }, 15000);

    test('unknown resident_id returns 404 with no fallback', async () => {
      const h = buildHarness();
      const res = await request(h.app).get('/api/resident-notes?terrarium=habitat-1&resident_id=unknown-res');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOTE_RESIDENT_NOT_FOUND');
    }, 15000);

    test('unknown terrarium returns 404', async () => {
      const h = buildHarness();
      const res = await request(h.app).get('/api/resident-notes?terrarium=unknown-hab&date=2026-08-01');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOTE_TERRARIUM_NOT_FOUND');
    }, 15000);
  });
});
