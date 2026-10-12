'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentNotesRouter } = require('../routes/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { isRowTextValid, validateNoteText, projectResidentView, projectDateView } = require('../lib/resident-note-ledger');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;
const hash = buf => crypto.createHash('sha256').update(buf).digest('hex');

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-char-limits-'));
  roots.push(root);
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
      { id: 'res-active', name: 'Active Resident', species: 'Example', active: true }
    ],
    primary_resident_id: 'res-active',
    periods: [
      { resident_id: 'res-active', start_at: '2026-01-01T00:00:00Z', end_at: null }
    ],
    provenance: { source: 'test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));

  const lifecycle = createResidentLifecycleService({ fs });
  const deps = {
    fs,
    path,
    crypto,
    now: () => new Date('2026-08-15T12:00:00.000Z'),
    loadAuthority: lifecycle.load,
    assertRepairClearLocked: lifecycle.assertRepairClearLocked,
    resolveScope: () => p,
    authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false,
    installationTimezone: 'UTC',
    withDemoFence: (_p, work) => work(),
    ...overrides
  };

  const service = createResidentNotesService(deps);
  const router = createResidentNotesRouter({ service });
  const app = express();
  app.use(express.json());
  app.use(router);

  return { root, obsDir, p, authority, lifecycle, service, router, app };
}

describe('resident-notes character limits (Unicode code points)', () => {
  describe('service create with character boundaries and lone surrogates', () => {
    test('creates ordinary note with 4000 emoji (16000 UTF-8 bytes) and persists exact bytes', async () => {
      const s = setup();
      const emoji4000 = '🦎'.repeat(4000);
      expect([...emoji4000].length).toBe(4000);
      expect(Buffer.byteLength(emoji4000, 'utf8')).toBe(16000);

      const opId = id(101);
      const res = await s.service.create({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: opId,
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: emoji4000
        }
      });

      expect(res.replayed).toBe(false);
      expect(res.item.note).toBe(emoji4000);
      expect(res.item.note_id).toBe(opId);

      // Verify on-disk line
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const content = fs.readFileSync(dayFile, 'utf8').trim();
      const persisted = JSON.parse(content);
      expect(persisted.note).toBe(emoji4000);
      expect(Buffer.byteLength(persisted.note, 'utf8')).toBe(16000);

      // Verify list endpoint reads it back
      const listRes = await s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' }
      });
      expect(listRes.items).toHaveLength(1);
      expect(listRes.items[0].note).toBe(emoji4000);
      expect(listRes.unavailable).toHaveLength(0);
    });

    test('rejects ordinary note create with 4001 characters across character widths', async () => {
      const s = setup();
      const samples = [
        { char: 'a', bytes: 4001 },
        { char: 'é', bytes: 8002 },
        { char: '€', bytes: 12003 },
        { char: '🦎', bytes: 16004 }
      ];

      for (let i = 0; i < samples.length; i++) {
        const { char } = samples[i];
        const text4001 = char.repeat(4001);
        await expect(s.service.create({
          request: {},
          query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
          body: {
            operation_id: id(200 + i),
            context_epoch: s.authority.context_epoch,
            date: '2026-08-01',
            note: text4001
          }
        })).rejects.toMatchObject({
          code: 'NOTE_INVALID_NOTE',
          status: 400,
          message: 'Notes can be at most 4000 characters.'
        });
      }
    });

    test('rejects ordinary note create with lone surrogate', async () => {
      const s = setup();
      await expect(s.service.create({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(301),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: 'Invalid \uD800 surrogate'
        }
      })).rejects.toMatchObject({
        code: 'NOTE_INVALID_NOTE',
        status: 400
      });
    });
  });

  describe('service revise with character boundaries', () => {
    test('ordinary note revision allows up to 4000 emoji (16000 bytes) and rejects 4001 emoji', async () => {
      const s = setup();
      const rootId = id(401);
      await s.service.create({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: rootId,
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: 'Initial text'
        }
      });

      const emoji4000 = '🦎'.repeat(4000);
      const reviseRes = await s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: rootId,
        body: {
          operation_id: id(402),
          context_epoch: s.authority.context_epoch,
          revises: rootId,
          note: emoji4000
        }
      });
      expect(reviseRes.item.note).toBe(emoji4000);

      // Revise with 4001 emoji fails with 4000 character limit message
      const emoji4001 = '🦎'.repeat(4001);
      await expect(s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: rootId,
        body: {
          operation_id: id(403),
          context_epoch: s.authority.context_epoch,
          revises: id(402),
          note: emoji4001
        }
      })).rejects.toMatchObject({
        code: 'NOTE_INVALID_NOTE',
        status: 400,
        message: 'Notes can be at most 4000 characters.'
      });
    });

    test('linked note revision allows up to 16000 emoji (64000 bytes) and rejects 16001 characters', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const sourceLine = Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-01T10:00:00.000Z',
        note: 'General note to link'
      }));
      fs.writeFileSync(dayFile, Buffer.concat([sourceLine, Buffer.from('\n')]));

      const linkOpId = id(501);
      const linkRes = await s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: linkOpId,
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          source_timestamp: '2026-08-01T10:00:00.000Z',
          source_line_sha256: hash(sourceLine)
        }
      });
      expect(linkRes.item.note).toBe('General note to link');

      // Revise linked note with 16000 emoji (64000 UTF-8 bytes)
      const emoji16000 = '🦎'.repeat(16000);
      expect(Buffer.byteLength(emoji16000, 'utf8')).toBe(64000);
      const reviseRes = await s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: linkOpId,
        body: {
          operation_id: id(502),
          context_epoch: s.authority.context_epoch,
          revises: linkOpId,
          note: emoji16000
        }
      });
      expect(reviseRes.item.note).toBe(emoji16000);

      // Revise with 16001 characters fails with 16000 character limit message
      const text16001 = 'x'.repeat(16001);
      await expect(s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: linkOpId,
        body: {
          operation_id: id(503),
          context_epoch: s.authority.context_epoch,
          revises: id(502),
          note: text16001
        }
      })).rejects.toMatchObject({
        code: 'NOTE_INVALID_NOTE',
        status: 400,
        message: 'Notes can be at most 16000 characters.'
      });
    });
  });

  describe('service link with character limits', () => {
    test('links caretaker note containing 4000 emoji (16000 bytes) and 16000 emoji (64000 bytes)', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

      // 1. Caretaker note with 4000 emoji (16000 bytes)
      const emoji4000 = '🦎'.repeat(4000);
      const line4000 = Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-01T10:00:00.000Z',
        note: emoji4000
      }));
      fs.writeFileSync(dayFile, Buffer.concat([line4000, Buffer.from('\n')]));

      const res4000 = await s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(601),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          source_timestamp: '2026-08-01T10:00:00.000Z',
          source_line_sha256: hash(line4000)
        }
      });
      expect(res4000.item.note).toBe(emoji4000);

      // 2. Caretaker note with 16000 emoji (64000 bytes) on another date
      const dayFile2 = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      const emoji16000 = '🐢'.repeat(16000);
      const line16000 = Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-02T10:00:00.000Z',
        note: emoji16000
      }));
      fs.writeFileSync(dayFile2, Buffer.concat([line16000, Buffer.from('\n')]));

      const res16000 = await s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(602),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: hash(line16000)
        }
      });
      expect(res16000.item.note).toBe(emoji16000);
    });

    test('rejects linking caretaker note exceeding 16000 code points with 400 NOTE_SOURCE_UNSUPPORTED', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const emoji16001 = '🦎'.repeat(16001);
      const line16001 = Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-01T10:00:00.000Z',
        note: emoji16001
      }));
      fs.writeFileSync(dayFile, Buffer.concat([line16001, Buffer.from('\n')]));

      await expect(s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(701),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          source_timestamp: '2026-08-01T10:00:00.000Z',
          source_line_sha256: hash(line16001)
        }
      })).rejects.toMatchObject({
        code: 'NOTE_SOURCE_UNSUPPORTED',
        status: 400
      });
    });

    test('rejects linking caretaker note with lone surrogate with 400 NOTE_SOURCE_UNSUPPORTED', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const surrogateLine = Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-01T10:00:00.000Z',
        note: 'Ill-formed \uD800 note'
      }));
      fs.writeFileSync(dayFile, Buffer.concat([surrogateLine, Buffer.from('\n')]));

      await expect(s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(702),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          source_timestamp: '2026-08-01T10:00:00.000Z',
          source_line_sha256: hash(surrogateLine)
        }
      })).rejects.toMatchObject({
        code: 'NOTE_SOURCE_UNSUPPORTED',
        status: 400
      });
    });
  });

  describe('HTTP endpoints integration', () => {
    test('POST /api/resident-notes accepts 4000 emoji (16000 bytes) and returns 201', async () => {
      const s = setup();
      const emoji4000 = '🦎'.repeat(4000);
      const res = await request(s.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-active')
        .send({
          operation_id: id(801),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: emoji4000
        });

      expect(res.status).toBe(201);
      expect(res.body.note).toBe(emoji4000);
      expect(res.body.note_id).toBe(id(801));
    });

    test('POST /api/resident-notes rejects 4001 emoji with 400 and character error message', async () => {
      const s = setup();
      const emoji4001 = '🦎'.repeat(4001);
      const res = await request(s.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-active')
        .send({
          operation_id: id(802),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: emoji4001
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        code: 'NOTE_INVALID_NOTE',
        error: 'Notes can be at most 4000 characters.',
        retryable: false
      });
    });

    test('POST /api/resident-notes rejects JSON request with lone surrogate escape', async () => {
      const s = setup();
      const payload = JSON.stringify({
        operation_id: id(803),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        note: 'Bad \uD800 surrogate'
      });

      const res = await request(s.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-active')
        .set('Content-Type', 'application/json')
        .send(payload);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('NOTE_INVALID_NOTE');
      expect(res.body.retryable).toBe(false);
    });

    test('POST /api/resident-notes/:noteId/revisions rejects 4001 chars with character error message', async () => {
      const s = setup();
      const rootId = id(804);
      await request(s.app)
        .post('/api/resident-notes?terrarium=habitat-1&resident_id=res-active')
        .send({
          operation_id: rootId,
          context_epoch: s.authority.context_epoch,
          date: '2026-08-01',
          note: 'Root'
        });

      const res = await request(s.app)
        .post(`/api/resident-notes/${rootId}/revisions?terrarium=habitat-1&resident_id=res-active`)
        .send({
          operation_id: id(805),
          context_epoch: s.authority.context_epoch,
          revises: rootId,
          note: 'a'.repeat(4001)
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        code: 'NOTE_INVALID_NOTE',
        error: 'Notes can be at most 4000 characters.',
        retryable: false
      });
    });
  });
});
