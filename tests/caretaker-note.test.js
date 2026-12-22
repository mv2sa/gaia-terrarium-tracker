'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createCaretakerNoteService, validDate } = require('../lib/services/caretaker-note');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { selectCaretakerNote, selectCaretakerNoteFromCandidates, splitBufferLines } = require('../lib/caretaker-note-select');
const { scanObservations } = require('../lib/resident-note-scan');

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'caretaker-note-test-'));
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
      { id: 'res-other', name: 'Other Resident', species: 'Example', active: true }
    ],
    primary_resident_id: 'res-active',
    periods: [
      { resident_id: 'res-active', start_at: '2026-01-01T00:00:00Z', end_at: null },
      { resident_id: 'res-other', start_at: '2026-01-01T00:00:00Z', end_at: null }
    ],
    provenance: { source: 'test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));

  const lifecycle = createResidentLifecycleService({ fs });
  const residentNotesDeps = {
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
    ...overrides.residentNotes
  };

  const residentService = createResidentNotesService(residentNotesDeps);

  const caretakerDeps = {
    fs,
    observationJsonlPath: (dir, date) => validDate(date) ? path.join(dir, `${date}-observations.jsonl`) : null,
    dateFactory: () => new Date('2026-08-15T12:00:00.000Z'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    ...overrides.caretaker
  };
  const caretakerService = createCaretakerNoteService(caretakerDeps);

  return { root, obsDir, p, authority, residentService, caretakerService, caretakerDeps };
}

test('a Demo reset ahead of an admitted day note prevents append under the lifecycle lock', async () => {
  const appendObservationEntry = jest.fn();
  let locked = false;
  const s = setup({ caretaker: {
    observationLogStore: { appendObservationEntry },
    withWorkspaceLifecycleLock: async (root, work) => {
      expect(root).toBe(s.root);
      locked = true;
      try { return await work(); } finally { locked = false; }
    },
    assertWorkspaceGeneration: () => {
      expect(locked).toBe(true);
      throw Object.assign(new Error('Workspace changed'), { code: 'DEMO_WORKSPACE_STALE' });
    }
  } });
  const result = await s.caretakerService.saveNote({ ...s.p, demo: true, workspaceRoot: s.root }, { date: '2026-08-01', note: 'Draft' });
  expect(result).toMatchObject({ status: 409, body: { code: 'DEMO_WORKSPACE_STALE' } });
  expect(appendObservationEntry).not.toHaveBeenCalled();
});

describe('LB-06 Review MUST-FIX 1: Damaging a linked chain blocks duplicate linking', () => {
  test('damaged chain still blocks re-linking with 409, leaves day file byte-identical, and appears in linked_resident_ids', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    const careLine = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Source note to link'
    }));
    fs.writeFileSync(dayFile, Buffer.concat([careLine, Buffer.from('\n')]));
    const careHash = hash(careLine);

    // 1. Link caretaker note to res-active
    const linkRes = await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(100),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: careHash
      }
    });
    expect(linkRes.replayed).toBe(false);

    // 2. Append a corrupt/damaged revision (version: 99) to that chain
    const damagedEdit = Buffer.from(JSON.stringify({
      type: 'resident_note',
      version: 99,
      note_id: id(100),
      revision_id: id(101),
      revises: id(100),
      terrarium_id: s.p.terrariumId,
      resident_id: 'res-active',
      date: '2026-08-01',
      note: 'Damaged edit version 99',
      context_epoch: s.authority.context_epoch,
      entered_at: '2026-08-01T11:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: 'a'.repeat(64)
    }));
    fs.appendFileSync(dayFile, Buffer.concat([damagedEdit, Buffer.from('\n')]));
    const fileBytesBeforeAttempt = fs.readFileSync(dayFile);

    // 3. Attempt to link the same source and resident with a NEW operation UUID id(102)
    await expect(s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(102),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: careHash
      }
    })).rejects.toMatchObject({ code: 'NOTE_ALREADY_LINKED', status: 409 });

    // File must be byte-identical (no append occurred)
    expect(fs.readFileSync(dayFile)).toEqual(fileBytesBeforeAttempt);

    // 4. Date view still reflects res-active in linked_resident_ids
    const dateView = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(dateView.general_note).toEqual({
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Source note to link',
      line_sha256: careHash,
      linked_resident_ids: ['res-active']
    });
    expect(dateView.unavailable).toEqual([{
      note_id: id(100),
      date: '2026-08-01',
      resident_id: 'res-active'
    }]);
  });
});

describe('LB-06 Review MUST-FIX 2: Date view fail-closed reading without unverified bypass', () => {
  test('EACCES on day file throws 503 NOTE_HISTORY_UNAVAILABLE, not 200 with general_note: null', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(dayFile, JSON.stringify({ type: 'caretaker_note', note: 'secret' }) + '\n');

    // Simulate EACCES on fs.promises.open for this file
    const realOpen = fs.promises.open;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags) => {
      if (typeof filePath === 'string' && filePath.includes('2026-08-01-observations.jsonl')) {
        const err = new Error('Permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return realOpen.call(fs.promises, filePath, flags);
    });

    await expect(s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });
  });

  test('disappearance of an enumerated file throws 503 NOTE_HISTORY_UNAVAILABLE, not 200 with general_note: null', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(dayFile, JSON.stringify({ type: 'caretaker_note', note: 'ephemeral' }) + '\n');

    const realOpen = fs.promises.open;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags) => {
      if (typeof filePath === 'string' && filePath.includes('2026-08-01-observations.jsonl')) {
        const err = new Error('No such file or directory');
        err.code = 'ENOENT';
        throw err;
      }
      return realOpen.call(fs.promises, filePath, flags);
    });

    await expect(s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });
  });
});

describe('LB-06 Review MUST-FIX 3: Parity with GET /api/caretaker-note and unsupported note handling', () => {
  test('parity: invalid UTF-8 in latest note matches GET /api/caretaker-note; linking returns 400 NOTE_SOURCE_UNSUPPORTED', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    const olderValid = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid older caretaker note'
    }));
    // Latest note contains an invalid UTF-8 byte 0xff
    const latestInvalidUtf8 = Buffer.concat([
      Buffer.from('{"type":"caretaker_note","timestamp":"2026-08-01T12:00:00.000Z","note":"bad '),
      Buffer.from([0xff]),
      Buffer.from(' byte"}')
    ]);

    fs.writeFileSync(dayFile, Buffer.concat([olderValid, Buffer.from('\n'), latestInvalidUtf8, Buffer.from('\n')]));
    const latestHash = hash(latestInvalidUtf8);

    // 1. GET /api/caretaker-note selects the latest line with replacement character
    const caretakerRes = s.caretakerService.getNote(s.p, '2026-08-01');
    expect(caretakerRes.body).toMatchObject({
      type: 'caretaker_note',
      timestamp: '2026-08-01T12:00:00.000Z',
      note: 'bad \uFFFD byte'
    });

    // 2. Date view general_note matches GET /api/caretaker-note exactly
    const dateView = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(dateView.general_note).toEqual({
      timestamp: '2026-08-01T12:00:00.000Z',
      note: caretakerRes.body.note,
      line_sha256: latestHash,
      linked_resident_ids: []
    });

    // 3. Linking the latest note returns 400 NOTE_SOURCE_UNSUPPORTED and does NOT substitute the older note
    await expect(s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(300),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T12:00:00.000Z',
        source_line_sha256: latestHash
      }
    })).rejects.toMatchObject({ code: 'NOTE_SOURCE_UNSUPPORTED', status: 400 });
  });

  test('parity: BOM-prefixed latest row is rejected by JSON.parse; both select the older valid note', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    const olderValid = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid older caretaker note'
    }));
    const bomPrefixed = Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from(JSON.stringify({
        type: 'caretaker_note',
        timestamp: '2026-08-01T12:00:00.000Z',
        note: 'BOM latest row'
      }))
    ]);

    fs.writeFileSync(dayFile, Buffer.concat([olderValid, Buffer.from('\n'), bomPrefixed, Buffer.from('\n')]));
    const olderHash = hash(olderValid);

    // 1. GET /api/caretaker-note rejects the BOM row and returns olderValid
    const caretakerRes = s.caretakerService.getNote(s.p, '2026-08-01');
    expect(caretakerRes.body).toMatchObject({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid older caretaker note'
    });

    // 2. Date view general_note matches GET /api/caretaker-note exactly
    const dateView = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(dateView.general_note).toEqual({
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid older caretaker note',
      line_sha256: olderHash,
      linked_resident_ids: []
    });

    // 3. Linking the older note (which was selected) succeeds
    const linkRes = await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(301),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: olderHash
      }
    });
    expect(linkRes.replayed).toBe(false);
    expect(linkRes.item.note).toBe('Valid older caretaker note');
  });

  test('unsupported note (empty, control chars, too long) is reported in date view but returns 400 NOTE_SOURCE_UNSUPPORTED on link', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    // Case 1: Empty note
    const emptyNoteLine = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: ''
    }));
    fs.writeFileSync(dayFile, Buffer.concat([emptyNoteLine, Buffer.from('\n')]));
    const emptyHash = hash(emptyNoteLine);

    const viewEmpty = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(viewEmpty.general_note.note).toBe('');

    await expect(s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(310),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T10:00:00.000Z',
        source_line_sha256: emptyHash
      }
    })).rejects.toMatchObject({ code: 'NOTE_SOURCE_UNSUPPORTED', status: 400 });

    // Case 2: Control characters
    const controlCharLine = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T11:00:00.000Z',
      note: 'Hello \u0007 bell'
    }));
    fs.writeFileSync(dayFile, Buffer.concat([controlCharLine, Buffer.from('\n')]));
    const controlHash = hash(controlCharLine);

    const viewControl = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(viewControl.general_note.note).toBe('Hello \u0007 bell');

    await expect(s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(311),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T11:00:00.000Z',
        source_line_sha256: controlHash
      }
    })).rejects.toMatchObject({ code: 'NOTE_SOURCE_UNSUPPORTED', status: 400 });

    // Case 3: Too long (> 16000 bytes)
    const tooLongLine = Buffer.from(JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T12:00:00.000Z',
      note: 'x'.repeat(16001)
    }));
    fs.writeFileSync(dayFile, Buffer.concat([tooLongLine, Buffer.from('\n')]));
    const tooLongHash = hash(tooLongLine);

    const viewTooLong = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(viewTooLong.general_note.note).toBe('x'.repeat(16001));

    await expect(s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(312),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T12:00:00.000Z',
        source_line_sha256: tooLongHash
      }
    })).rejects.toMatchObject({ code: 'NOTE_SOURCE_UNSUPPORTED', status: 400 });
  });
});

describe('caretaker-note service & selector unit edge cases', () => {
  test('caretaker service getNote returns 500 on non-ENOENT read error', () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(dayFile, 'data\n');

    jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      const err = new Error('Disk IO failure');
      err.code = 'EIO';
      throw err;
    });

    const res = s.caretakerService.getNote(s.p, '2026-08-01');
    expect(res).toEqual({ status: 500, body: { error: 'Failed to read caretaker note.' } });
    expect(s.caretakerDeps.logger.error).toHaveBeenCalled();
  });

  test('caretaker service getNote returns empty note when file has no caretaker note or does not exist', () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

    // Non-existent file (ENOENT)
    expect(s.caretakerService.getNote(s.p, '2026-08-01')).toEqual({ body: { note: '' } });

    // File exists with unrelated line
    fs.writeFileSync(dayFile, JSON.stringify({ type: 'sensor_reading', val: 1 }) + '\n');
    expect(s.caretakerService.getNote(s.p, '2026-08-01')).toEqual({ body: { note: '' } });
  });

  test('caretaker service getNote and saveNote parameter validation and failure branches', async () => {
    const s = setup();
    expect(s.caretakerService.getNote(s.p, 'bad-date')).toMatchObject({ status: 400 });

    const nullPathService = createCaretakerNoteService({
      ...s.caretakerDeps,
      observationJsonlPath: () => null
    });
    expect(nullPathService.getNote(s.p, '2026-08-01')).toMatchObject({ status: 400, body: { error: 'Invalid observation date' } });

    expect(await s.caretakerService.saveNote(s.p, { date: 'bad-date', note: 'test' })).toMatchObject({ status: 400 });

    // Save note happy path
    const saved = await s.caretakerService.saveNote(s.p, { date: '2026-08-01', note: 'Valid saved note' });
    expect(saved).toMatchObject({
      body: {
        success: true,
        entry: {
          type: 'caretaker_note',
          note: 'Valid saved note'
        }
      }
    });

    // Save note with omitted note defaults to empty string
    const savedDefault = await s.caretakerService.saveNote(s.p, { date: '2026-08-01' });
    expect(savedDefault).toMatchObject({
      body: {
        success: true,
        entry: {
          type: 'caretaker_note',
          note: ''
        }
      }
    });

    // Save note append error branch
    const failingStoreService = createCaretakerNoteService({
      ...s.caretakerDeps,
      observationLogStore: {
        appendObservationEntry: jest.fn().mockRejectedValue(new Error('Append failure'))
      }
    });
    const failedSave = await failingStoreService.saveNote(s.p, { date: '2026-08-01', note: 'Will fail' });
    expect(failedSave).toMatchObject({ status: 500, body: { error: expect.stringContaining('Failed to save caretaker note') } });
  });

  test('caretaker service saveNote rejects non-string note', async () => {
    const s = setup();
    const res = await s.caretakerService.saveNote(s.p, { date: '2026-08-01', note: 123 });
    expect(res).toEqual({ status: 400, body: { error: 'Note must be text.' } });
  });

  test('selectCaretakerNote helper coverage for null/empty and string input', () => {
    expect(selectCaretakerNote(null)).toBeNull();
    expect(selectCaretakerNote(Buffer.alloc(0))).toBeNull();
    expect(selectCaretakerNote('')).toBeNull();

    // String input
    const jsonStr = JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'From string' });
    const selected = selectCaretakerNote(jsonStr);
    expect(selected.note).toBe('From string');
    expect(selected.type).toBe('caretaker_note');

    // No newline at end
    const split = splitBufferLines(Buffer.from('one\ntwo'));
    expect(split.map(b => b.toString('utf8'))).toEqual(['one', 'two']);
  });

  test('extractGeneralNote and checkDuplicateLink branch coverage across multiple dates and timestamps', async () => {
    const s = setup();
    const day1File = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const day2File = path.join(s.obsDir, '2026-08-02-observations.jsonl');

    // Day 1 has care note 1 and care note 2
    const care1 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T08:00:00.000Z', note: 'Care 1' }));
    const care2 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T09:00:00.000Z', note: 'Care 2' }));
    fs.writeFileSync(day1File, Buffer.concat([care1, Buffer.from('\n'), care2, Buffer.from('\n')]));

    // Day 2 has care note 3
    const care3 = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-02T10:00:00.000Z', note: 'Care 3' }));
    fs.writeFileSync(day2File, Buffer.concat([care3, Buffer.from('\n')]));

    // Link care 1 for res-active on Day 1
    await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(400),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T08:00:00.000Z',
        source_line_sha256: hash(care1)
      }
    });

    // Link care 3 for res-other on Day 2
    await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-other' },
      body: {
        operation_id: id(401),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-02',
        source_timestamp: '2026-08-02T10:00:00.000Z',
        source_line_sha256: hash(care3)
      }
    });

    // View Day 1: latest general note is care2 (timestamp 09:00:00).
    // The roots evaluated in extractGeneralNote include:
    // 1. Root on Day 1 with timestamp 08:00:00 (date matches, but timestamp does not match care2)
    // 2. Root on Day 2 (date does not match 2026-08-01)
    const viewDay1 = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(viewDay1.general_note.note).toBe('Care 2');
    expect(viewDay1.general_note.linked_resident_ids).toEqual([]);

    // Check checkDuplicateLink branches:
    // Try to link care 2 to res-active (res-active has linked root for care 1, so resident matches, date matches, but timestamp differs)
    const linkRes = await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(402),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        source_timestamp: '2026-08-01T09:00:00.000Z',
        source_line_sha256: hash(care2)
      }
    });
    expect(linkRes.replayed).toBe(false);

    // Try to link care 3 to res-active on Day 2 (res-other has linked root on Day 2, so resident differs)
    const linkRes2 = await s.residentService.link({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: {
        operation_id: id(403),
        context_epoch: s.authority.context_epoch,
        date: '2026-08-02',
        source_timestamp: '2026-08-02T10:00:00.000Z',
        source_line_sha256: hash(care3)
      }
    });
    expect(linkRes2.replayed).toBe(false);
  });
});

describe('scan budget enforcement before caretaker selection & hashing', () => {
  test('oversized caretaker line rejected with NOTE_SCAN_LIMIT before any selection or hash work', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const longCaretakerNote = JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'A'.repeat(250)
    }) + '\n';
    fs.writeFileSync(dayFile, longCaretakerNote);

    const hashSpy = jest.fn();
    const customCrypto = {
      createHash: (...args) => {
        hashSpy(...args);
        return crypto.createHash(...args);
      }
    };

    await expect(scanObservations({
      fs,
      observationsDir: s.obsDir,
      limits: { maxLineBytes: 100 },
      crypto: customCrypto
    })).rejects.toMatchObject({ code: 'NOTE_SCAN_LIMIT', status: 503 });

    expect(hashSpy).not.toHaveBeenCalled();
  });

  test('excess blank lines rejected with NOTE_SCAN_LIMIT before any selection or hash work', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const content = '\n'.repeat(20) + JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Valid note after blank lines'
    }) + '\n';
    fs.writeFileSync(dayFile, content);

    const hashSpy = jest.fn();
    const customCrypto = {
      createHash: (...args) => {
        hashSpy(...args);
        return crypto.createHash(...args);
      }
    };

    await expect(scanObservations({
      fs,
      observationsDir: s.obsDir,
      limits: { maxScannedLines: 5 },
      crypto: customCrypto
    })).rejects.toMatchObject({ code: 'NOTE_SCAN_LIMIT', status: 503 });

    expect(hashSpy).not.toHaveBeenCalled();
  });

  test('deadline exceeded after selection throws NOTE_SCAN_LIMIT', async () => {
    const s = setup();
    const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(dayFile, JSON.stringify({
      type: 'caretaker_note',
      timestamp: '2026-08-01T10:00:00.000Z',
      note: 'Note before timeout'
    }) + '\n');

    let time = 1000;
    let calls = 0;
    const now = () => {
      calls++;
      if (calls > 8) {
        time = 5000;
      }
      return time;
    };

    await expect(scanObservations({
      fs,
      observationsDir: s.obsDir,
      limits: { maxScanMs: 50 },
      now
    })).rejects.toMatchObject({ code: 'NOTE_SCAN_LIMIT', status: 503 });
  });
});

describe('differential equivalence of selectCaretakerNote and candidate-based selection', () => {
  const CARETAKER_NOTE_BUF = Buffer.from('caretaker_note');
  const ESCAPE_BUF = Buffer.from('\\u');

  function collectCandidates(buffer) {
    const lines = splitBufferLines(buffer);
    return lines.filter(l => l.includes(CARETAKER_NOTE_BUF) || l.includes(ESCAPE_BUF));
  }

  const testCases = [
    {
      name: 'standard single note',
      buffer: Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'hello' }) + '\n')
    },
    {
      name: 'multiple notes, latest wins',
      buffer: Buffer.from([
        JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T09:00:00Z', note: 'first' }),
        JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'second' })
      ].join('\n') + '\n')
    },
    {
      name: 'invalid UTF-8 in note',
      buffer: Buffer.concat([
        Buffer.from('{"type":"caretaker_note","timestamp":"2026-08-01T10:00:00Z","note":"bad '),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(' byte"}\n')
      ])
    },
    {
      name: 'BOM-prefixed line rejected, older selected',
      buffer: Buffer.concat([
        Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T09:00:00Z', note: 'older' }) + '\n'),
        Buffer.from([0xEF, 0xBB, 0xBF]),
        Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'bom' }) + '\n')
      ])
    },
    {
      name: 'CRLF line endings',
      buffer: Buffer.from('{"type":"caretaker_note","timestamp":"2026-08-01T10:00:00Z","note":"crlf"}\r\n')
    },
    {
      name: 'blank lines, whitespace, and empty lines',
      buffer: Buffer.from('\n  \n\t\n' + JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'spaced' }) + '\n\n   \n')
    },
    {
      name: 'malformed JSON lines followed by valid note',
      buffer: Buffer.from('{bad json\n{"type":\n' + JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-01T10:00:00Z', note: 'valid' }) + '\n{also bad\n')
    },
    {
      name: '\\u-escaped type string (\\u0063aretaker_note)',
      buffer: Buffer.from('{"type":"\\u0063aretaker_note","timestamp":"2026-08-01T10:00:00Z","note":"escaped c"}\n')
    },
    {
      name: '\\u-escaped type string inside word (c\\u0061retaker_note)',
      buffer: Buffer.from('{"type":"c\\u0061retaker_note","timestamp":"2026-08-01T10:00:00Z","note":"escaped a"}\n')
    },
    {
      name: 'caretaker_note in unrelated field, not type',
      buffer: Buffer.from(JSON.stringify({ type: 'other_type', note: 'caretaker_note' }) + '\n')
    },
    {
      name: 'empty file',
      buffer: Buffer.alloc(0)
    },
    {
      name: 'only unrelated lines',
      buffer: Buffer.from('{"type":"sensor","val":1}\n{"type":"resident_note","note":"test"}\n')
    }
  ];

  for (const tc of testCases) {
    test(`differential parity: ${tc.name}`, () => {
      const direct = selectCaretakerNote(tc.buffer);
      const candidates = collectCandidates(tc.buffer);
      const fromCandidates = selectCaretakerNoteFromCandidates(candidates);

      if (direct === null) {
        expect(fromCandidates).toBeNull();
      } else {
        expect(fromCandidates).not.toBeNull();
        expect(fromCandidates.type).toBe(direct.type);
        expect(fromCandidates.timestamp).toBe(direct.timestamp);
        expect(fromCandidates.note).toBe(direct.note);
        expect(fromCandidates.line_sha256).toBe(direct.line_sha256);
        expect(fromCandidates.isValidUtf8).toBe(direct.isValidUtf8);
        expect(Buffer.compare(fromCandidates.rawLine, direct.rawLine)).toBe(0);
      }
    });
  }

  test('selectCaretakerNoteFromCandidates edge cases: null, empty, non-matching', () => {
    expect(selectCaretakerNoteFromCandidates(null)).toBeNull();
    expect(selectCaretakerNoteFromCandidates([])).toBeNull();
    expect(selectCaretakerNoteFromCandidates([Buffer.from('not json\n'), Buffer.from('{"type":"other"}\n')])).toBeNull();
  });

  test('assertLiveScope asserts workspace generation in demo mode', async () => {
    const assertWorkspaceGeneration = jest.fn();
    const s = setup({
      residentNotes: {
        assertWorkspaceGeneration
      }
    });
    s.p.demo = true;
    const view = await s.residentService.list({
      request: {},
      query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
    });
    expect(view).toBeDefined();
    expect(assertWorkspaceGeneration).toHaveBeenCalledWith(s.p);
  });
});
