'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createObservationLogStore } = require('../lib/observation-log-store');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-linking-'));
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
      { id: 'res-active', name: 'Active Resident', species: 'Example', active: true },
      { id: 'res-archived', name: 'Archived Resident', species: 'Example', active: false },
      { id: 'res-other', name: 'Other Resident', species: 'Example', active: true }
    ],
    primary_resident_id: 'res-active',
    periods: [
      { resident_id: 'res-archived', start_at: '2025-01-01T00:00:00Z', end_at: '2026-01-01T00:00:00Z' },
      { resident_id: 'res-active', start_at: '2026-01-01T00:00:00Z', end_at: null },
      { resident_id: 'res-other', start_at: '2026-01-01T00:00:00Z', end_at: null }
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
  return { root, obsDir, p, authority, lifecycle, service, deps };
}

describe('link and date view general_note (LB-06)', () => {
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

  test('link happy path: byte-exact copy, earlier revision citeable, and server-built source', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    // Two caretaker note revisions in the file
    const line1 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T09:00:00.000Z', note: 'First caretaker note revision' }));
    const line2 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Second caretaker note revision' }));
    fs.writeFileSync(dayFile, Buffer.concat([line1, Buffer.from('\n'), line2, Buffer.from('\n')]));

    const line1Hash = hash(line1);
    const linkInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(200),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T09:00:00.000Z',
        source_line_sha256: line1Hash
      }
    };

    const res = await s.service.link(linkInput);
    expect(res.replayed).toBe(false);
    expect(res.item).toMatchObject({
      note_id: id(200),
      revision_id: id(200),
      date: '2026-08-01',
      note: 'First caretaker note revision',
      source: {
        type: 'caretaker_note',
        date: '2026-08-01',
        timestamp: '2026-08-01T09:00:00.000Z',
        line_sha256: line1Hash
      }
    });
    expect(res.item.revisions).toHaveLength(1);
  });

  test('link happy path with CRLF line ending hashes preceding CR as part of line', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    const linePayload = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'CRLF caretaker note' }));
    const lineBytesWithCR = Buffer.concat([linePayload, Buffer.from('\r')]);
    const crlfHash = hash(lineBytesWithCR);

    fs.writeFileSync(dayFile, Buffer.concat([lineBytesWithCR, Buffer.from('\n')]));

    const linkInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(201),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: crlfHash
      }
    };

    const res = await s.service.link(linkInput);
    expect(res.replayed).toBe(false);
    expect(res.item.note).toBe('CRLF caretaker note');
    expect(res.item.source.line_sha256).toBe(crlfHash);
  });

  test('link fails with 409 NOTE_SOURCE_CHANGED when timestamp or line hash mismatches without appending', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'General note' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));
    const beforeBytes = fs.readFileSync(dayFile);

    // Wrong hash
    const badHashInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(202),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: 'f'.repeat(64)
      }
    };
    await expect(s.service.link(badHashInput)).rejects.toThrow('NOTE_SOURCE_CHANGED');
    expect(fs.readFileSync(dayFile)).toEqual(beforeBytes);

    // Wrong timestamp
    const badTimeInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(203),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T11:00:00.000Z',
        source_line_sha256: hash(line)
      }
    };
    await expect(s.service.link(badTimeInput)).rejects.toThrow('NOTE_SOURCE_CHANGED');
    expect(fs.readFileSync(dayFile)).toEqual(beforeBytes);

    // Missing file
    const missingFileInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(204),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-02',
        source_timestamp: '2026-08-02T10:00:00.000Z',
        source_line_sha256: hash(line)
      }
    };
    await expect(s.service.link(missingFileInput)).rejects.toThrow('NOTE_SOURCE_CHANGED');
  });

  test('link fails with 400 NOTE_SOURCE_UNSUPPORTED when note is empty, whitespace, control chars, or >16000 bytes', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    // Empty text
    const emptyLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: '   ' }));
    fs.writeFileSync(dayFile, Buffer.concat([emptyLine, Buffer.from('\n')]));
    const emptyInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(205),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(emptyLine)
      }
    };
    await expect(s.service.link(emptyInput)).rejects.toThrow('NOTE_SOURCE_UNSUPPORTED');

    // Control character
    const ctrlLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Bad\u0000text' }));
    fs.writeFileSync(dayFile, Buffer.concat([ctrlLine, Buffer.from('\n')]));
    const ctrlInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(206),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(ctrlLine)
      }
    };
    await expect(s.service.link(ctrlInput)).rejects.toThrow('NOTE_SOURCE_UNSUPPORTED');

    // >16000 bytes
    const longLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'a'.repeat(16001) }));
    fs.writeFileSync(dayFile, Buffer.concat([longLine, Buffer.from('\n')]));
    const longInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(207),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(longLine)
      }
    };
    await expect(s.service.link(longInput)).rejects.toThrow('NOTE_SOURCE_UNSUPPORTED');
  });

  test('link fails with 409 NOTE_ALREADY_LINKED if same resident links same source, but other resident succeeds', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Shared general note' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));
    const lineHash = hash(line);

    const linkActive = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(208),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: lineHash
      }
    };

    const res1 = await s.service.link(linkActive);
    expect(res1.replayed).toBe(false);

    // Attempt linking same source again for res-active -> 409 NOTE_ALREADY_LINKED
    const duplicateLink = {
      ...linkActive,
      body: { ...linkActive.body, operation_id: id(209) }
    };
    await expect(s.service.link(duplicateLink)).rejects.toThrow('NOTE_ALREADY_LINKED');

    // Linking same source for res-other succeeds!
    const linkOther = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-other' },
      body: {
        operation_id: id(210),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: lineHash
      }
    };
    const resOther = await s.service.link(linkOther);
    expect(resOther.replayed).toBe(false);
    expect(resOther.item.note_id).toBe(id(210));
  });

  test('exact replay returns 200 with full item including after note is superseded by edits', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Original caretaker text' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));
    const lineHash = hash(line);

    const linkInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(211),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: lineHash
      }
    };

    const initial = await s.service.link(linkInput);
    expect(initial.replayed).toBe(false);

    // Exact replay immediately returns 200 replayed
    const replay1 = await s.service.link(linkInput);
    expect(replay1.replayed).toBe(true);
    expect(replay1.item.note_id).toBe(id(211));
    expect(replay1.item.note).toBe('Original caretaker text');

    // Edit the note (superseding root)
    await s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(211),
      body: {
        operation_id: id(212),
        context_epoch: s.authority.context_epoch,
        revises: id(211),
        note: 'Revised text after linking'
      }
    });

    // Exact replay of the link operation still succeeds and returns current leaf
    const replayAfterEdit = await s.service.link(linkInput);
    expect(replayAfterEdit.replayed).toBe(true);
    expect(replayAfterEdit.item.note_id).toBe(id(211));
    expect(replayAfterEdit.item.note).toBe('Revised text after linking');
    expect(replayAfterEdit.item.revisions).toHaveLength(2);
    const before = fs.readFileSync(dayFile);
    s.authority.residents = s.authority.residents.filter(row => row.id !== 'res-active');
    s.authority.periods = s.authority.periods.filter(row => row.resident_id !== 'res-active');
    s.authority.primary_resident_id = 'res-other';
    s.authority.context_epoch = contextEpoch(s.authority);
    fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify(s.authority));
    const retired = await s.service.link(linkInput);
    expect(retired.replayed).toBe(true);
    expect(retired.item.note).toBe('Original caretaker text');
    expect(retired.item.revisions).toHaveLength(1);
    await expect(s.service.link({ ...linkInput, body: { ...linkInput.body, operation_id: id(213) } }))
      .rejects.toMatchObject({ code: 'NOTE_EPOCH_CONFLICT' });
    expect(fs.readFileSync(dayFile)).toEqual(before);
  });

  test('link validates epoch, occupancy, future date, and permits archived resident within occupancy', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Sample note' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));
    const lineHash = hash(line);

    // A linked root is also a new note for a particular resident.
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(220), context_epoch: 'stale', date: '2026-08-01', source_timestamp: '2026-08-01T10:00:00.000Z', source_line_sha256: lineHash }
    })).rejects.toMatchObject({ status: 409, code: 'NOTE_EPOCH_CONFLICT' });
    expect(fs.readFileSync(dayFile)).toEqual(Buffer.concat([line, Buffer.from('\n')]));

    // Future date -> 400 NOTE_FUTURE_DATE
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(221), context_epoch: s.authority.context_epoch, date: '2026-12-01', source_timestamp: '2026-08-01T10:00:00.000Z', source_line_sha256: lineHash }
    })).rejects.toThrow('NOTE_FUTURE_DATE');

    // Outside residency -> 409 NOTE_OUTSIDE_RESIDENCY
    const dayFile2025 = path.join(s.obsDir, '2025-06-01-observations.jsonl');
    const line2025 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2025-06-01T10:00:00.000Z', note: '2025 note' }));
    fs.writeFileSync(dayFile2025, Buffer.concat([line2025, Buffer.from('\n')]));
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(222), context_epoch: s.authority.context_epoch, date: '2025-06-01', source_timestamp: '2025-06-01T10:00:00.000Z', source_line_sha256: hash(line2025) }
    })).rejects.toThrow('NOTE_OUTSIDE_RESIDENCY');

    // Archived resident within occupancy -> 201 Created
    const resArchived = await s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-archived' },
      body: { operation_id: id(223), context_epoch: s.authority.context_epoch, date: '2025-06-01', source_timestamp: '2025-06-01T10:00:00.000Z', source_line_sha256: hash(line2025) }
    });
    expect(resArchived.replayed).toBe(false);
    expect(resArchived.item.note_id).toBe(id(223));
    expect(resArchived.item.source.date).toBe('2025-06-01');
  });

  test('auth revoked inside decide callback aborts link append preserving day file bytes', async () => {
    let inDayLockDecide = false;
    let shouldRevoke = false;

    const realStore = createObservationLogStore({ fs });
    const instrumentedStore = {
      ...realStore,
      conditionalAppendObservationEntry: async (dir, fileName, decide, options) => {
        return realStore.conditionalAppendObservationEntry(
          dir,
          fileName,
          (entries, raw) => {
            inDayLockDecide = true;
            try {
              return decide(entries, raw);
            } finally {
              inDayLockDecide = false;
            }
          },
          options
        );
      }
    };

    const s = setup({
      observationLogStore: instrumentedStore,
      authorize: () => {
        if (shouldRevoke && inDayLockDecide) {
          throw Object.assign(new Error('NOTE_FORBIDDEN'), { code: 'NOTE_FORBIDDEN', status: 403 });
        }
        return { kind: 'keeper', label: 'Keeper' };
      }
    });

    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Care note' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));
    const beforeBytes = fs.readFileSync(dayFile);

    shouldRevoke = true;
    const linkInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(230),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(line)
      }
    };

    await expect(s.service.link(linkInput)).rejects.toThrow('NOTE_FORBIDDEN');
    expect(fs.readFileSync(dayFile)).toEqual(beforeBytes);
  });

  test('link checks demo quota using actual serialized append bytes', async () => {
    let quotaCheckedBytes = null;
    const s = setup({
      assertDemoQuota: (_p, bytes) => {
        quotaCheckedBytes = bytes;
        if (bytes > 1000) throw Object.assign(new Error('NOTE_DEMO_QUOTA'), { code: 'NOTE_DEMO_QUOTA', status: 413 });
      }
    });

    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const shortLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Short note' }));
    const longLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T11:00:00.000Z', note: 'x'.repeat(2000) }));
    fs.writeFileSync(dayFile, Buffer.concat([shortLine, Buffer.from('\n'), longLine, Buffer.from('\n')]));

    // Short note within 1000 bytes succeeds
    const res = await s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(240),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(shortLine)
      }
    });
    expect(res.replayed).toBe(false);
    expect(quotaCheckedBytes).toBeGreaterThan(0);
    expect(quotaCheckedBytes).toBeLessThan(1000);

    // Long note exceeding 1000 bytes throws 413 NOTE_DEMO_QUOTA
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(241),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T11:00:00.000Z',
        source_line_sha256: hash(longLine)
      }
    })).rejects.toThrow('NOTE_DEMO_QUOTA');
  });

  test('date view general_note reflects latest caretaker_note line and linked_resident_ids, or null when absent', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    // When day file does not exist -> general_note: null
    const emptyView = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } });
    expect(emptyView.general_note).toBeNull();

    // Write two caretaker note revisions with blank lines and trailing whitespace without newline
    const rev1 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T09:00:00.000Z', note: 'Rev 1 general' }));
    const rev2 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T12:00:00.000Z', note: 'Rev 2 general' }));
    fs.writeFileSync(dayFile, Buffer.concat([rev1, Buffer.from('\n'), rev2, Buffer.from('\n\n   ')]));
    const rev2Hash = hash(rev2);

    // Before linking -> general_note exists, linked_resident_ids: []
    const viewBeforeLink = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } });
    expect(viewBeforeLink.general_note).toEqual({
      timestamp: '2026-08-01T12:00:00.000Z',
      note: 'Rev 2 general',
      line_sha256: rev2Hash,
      linked_resident_ids: []
    });

    // Link rev 2 for res-active
    await s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(250),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T12:00:00.000Z',
        source_line_sha256: rev2Hash
      }
    });

    // Link rev 2 for res-other
    await s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-other' },
      body: {
        operation_id: id(251),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T12:00:00.000Z',
        source_line_sha256: rev2Hash
      }
    });

    // After linking -> linked_resident_ids: ['res-active', 'res-other']
    const viewAfterLink = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } });
    expect(viewAfterLink.general_note.linked_resident_ids).toEqual(['res-active', 'res-other']);

    // Resident view also shows the linked note with its source
    const residentView = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' } });
    expect(residentView.items).toHaveLength(1);
    expect(residentView.items[0].source).toEqual({
      type: 'caretaker_note',
      date: '2026-08-01',
      timestamp: '2026-08-01T12:00:00.000Z',
      line_sha256: rev2Hash
    });

    // Caretaker note without timestamp defaults timestamp to null in general_note
    const noTimeLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', note: 'no timestamp note' }));
    fs.writeFileSync(dayFile, Buffer.concat([noTimeLine, Buffer.from('\n')]));
    const viewNoTime = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } });
    expect(viewNoTime.general_note.timestamp).toBeNull();
  });

  test('link appends with separator if day file was unterminated', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Unterminated note' }));
    fs.writeFileSync(dayFile, Buffer.concat([Buffer.from('\n'), line]));

    const res = await s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(260),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(line)
      }
    });
    expect(res.replayed).toBe(false);

    const finalContent = fs.readFileSync(dayFile, 'utf8');
    const lines = finalContent.split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).note).toBe('Unterminated note');
    expect(JSON.parse(lines[1]).note).toBe('Unterminated note');
  });

  test('link fails with 409 NOTE_SOURCE_CHANGED when matching line is invalid UTF-8 or invalid JSON', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
    const nonJson = Buffer.from('just a raw string');
    fs.writeFileSync(dayFile, Buffer.concat([badUtf8, Buffer.from('\n'), nonJson, Buffer.from('\n')]));

    // Citing hash of invalid UTF-8
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(270),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(badUtf8)
      }
    })).rejects.toThrow('NOTE_SOURCE_CHANGED');

    // Citing hash of non-JSON line
    await expect(s.service.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(271),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(nonJson)
      }
    })).rejects.toThrow('NOTE_SOURCE_CHANGED');
  });

  test('date view general_note skips invalid UTF-8 and non-JSON lines', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
    const nonJson = Buffer.from('not json');
    const validLine = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Valid general note' }));
    fs.writeFileSync(dayFile, Buffer.concat([validLine, Buffer.from('\n'), badUtf8, Buffer.from('\n'), nonJson, Buffer.from('\n')]));

    const view = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } });
    expect(view.general_note).toEqual({
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid general note',
      line_sha256: hash(validLine),
      linked_resident_ids: []
    });
  });

  test('link exact replay on quarantined chain returns 200 with unavailable: true', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00.000Z', note: 'Care note' }));
    fs.writeFileSync(dayFile, Buffer.concat([line, Buffer.from('\n')]));

    const linkInput = {
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(280),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: hash(line)
      }
    };

    const initial = await s.service.link(linkInput);
    expect(initial.replayed).toBe(false);

    fs.appendFileSync(dayFile, JSON.stringify({
      type: 'resident_note', version: 99, note_id: id(280), revision_id: id(281), revises: id(280),
      terrarium_id: s.p.terrariumId, resident_id: 'res-active', date: '2026-08-01', note: 'bad',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-01T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');

    const replay = await s.service.link(linkInput);
    expect(replay.replayed).toBe(true);
    expect(replay.item.unavailable).toBe(true);

    const conflictInput = {
      ...linkInput,
      body: { ...linkInput.body, date: '2026-08-02' }
    };
    await expect(s.service.link(conflictInput)).rejects.toThrow('NOTE_OPERATION_CONFLICT');
  });
});
