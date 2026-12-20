'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { computeRequestHash } = require('../lib/resident-note-ledger');
const { contextEpoch } = require('../lib/occupancy-authority');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-integrity-'));
  roots.push(dir);
  return dir;
}

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function setup(overrides = {}) {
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
      { id: 'res-active', name: 'Active Resident', species: 'Test', active: true },
      { id: 'res-other', name: 'Other Resident', species: 'Test', active: true }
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
  return { root, obsDir, p, authority, service, deps };
}

describe('resident-notes enclosure-wide decide integrity', () => {
  test('(a) an edit whose operation_id already exists as a revision_id in another day throws 409 NOTE_OPERATION_CONFLICT without append', async () => {
    const s = setup();
    // 1. Create a note on other day 2026-08-01 with operation_id id(99)
    await s.service.create({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(99), context_epoch: s.authority.context_epoch, date: '2026-08-01', note: 'Other day note' }
    });

    // 2. Create target note on 2026-08-02
    await s.service.create({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Target day root' }
    });

    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    const bytesBefore = fs.readFileSync(targetDayFile);

    // 3. Attempt to revise target note using id(99), which already exists on 2026-08-01
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(99), context_epoch: s.authority.context_epoch, note: 'Collision revise' }
    })).rejects.toMatchObject({ code: 'NOTE_OPERATION_CONFLICT', status: 409 });

    // Assert target day file is byte-identical (no extra append)
    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('(b) an orphan row on another day reserving incoming operation_id throws 409 NOTE_OPERATION_CONFLICT without append', async () => {
    const s = setup();
    // 1. Place an orphan row with revision_id id(88) on other day 2026-08-01
    const otherDayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const orphanRow = {
      type: 'resident_note', version: 1, note_id: id(77), revision_id: id(88), revises: id(66),
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'orphan',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'f'.repeat(64)
    };
    fs.writeFileSync(otherDayFile, JSON.stringify(orphanRow) + '\n');

    // 2. Create target note on 2026-08-02
    await s.service.create({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Target day root' }
    });

    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    const bytesBefore = fs.readFileSync(targetDayFile);

    // 3. Attempt to revise target note using id(88) reserved by orphan row
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(88), context_epoch: s.authority.context_epoch, note: 'Orphan collision revise' }
    })).rejects.toMatchObject({ code: 'NOTE_OPERATION_CONFLICT', status: 409 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('(c) another day file changes between scan and append throws 503 NOTE_HISTORY_UNAVAILABLE without append', async () => {
    let touched = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          const obsFile = path.join(dir, fileName);
          if (!touched) {
            touched = true;
            // Interleave a modification to 2026-08-01 right before decide runs
            const otherDayPath = path.join(dir, '2026-08-01-observations.jsonl');
            fs.appendFileSync(otherDayPath, '{"type":"photo","file":"p.jpg"}\n');
          }
          const raw = fs.readFileSync(obsFile);
          return decide([], raw);
        }
      }
    });

    // Seed 2026-08-01
    const otherDayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(otherDayFile, '{"type":"caretaker_note","note":"prior"}\n');

    // Create target note on 2026-08-02
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    // Attempt to revise: other day's file was modified between scan and decide
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'New edit' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('(d) quarantine-causing row present on another day for same chain throws 409 NOTE_REVISION_CONFLICT without append', async () => {
    const s = setup();
    // Seed 2026-08-01 with a bad revision claiming to belong to note id(1) with invalid version
    const otherDayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
    const badOtherDayRow = {
      type: 'resident_note', version: 99, note_id: id(1), revision_id: id(95), revises: id(1),
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'quarantine-trigger',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'b'.repeat(64)
    };
    fs.writeFileSync(otherDayFile, JSON.stringify(badOtherDayRow) + '\n');

    // Create target note on 2026-08-02
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    // Revise should fail because chain id(1) is quarantined by row on other day
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'New edit' }
    })).rejects.toMatchObject({ code: 'NOTE_REVISION_CONFLICT', status: 409 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('(e) concurrency test: concurrent revisions serialize into linear chain without forks or quarantine', async () => {
    const queues = new Map();
    const lock = async (key, work) => {
      const previous = queues.get(key) || Promise.resolve();
      const next = previous.then(work);
      queues.set(key, next.catch(() => {}));
      return next;
    };
    // This verifies revision ordering under the injected serialization contract,
    // not the filesystem lock's acquisition/busy behavior.
    const s = setup({ lock });
    await s.service.create({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Initial root' }
    });

    const [resA, resB] = await Promise.all([
      s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Edit A' }
      }),
      s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(3), context_epoch: s.authority.context_epoch, note: 'Edit B' }
      })
    ]);

    expect(resA.replayed).toBe(false);
    expect(resB.replayed).toBe(false);

    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    const lines = fs.readFileSync(targetDayFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0].revision_id).toBe(id(1));
    expect(lines[0].revises).toBeNull();

    expect(lines[1].revises).toBe(lines[0].revision_id);
    expect(lines[2].revises).toBe(lines[1].revision_id);

    const listRes = await s.service.list({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' }
    });
    expect(listRes.unavailable).toHaveLength(0);
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0].revisions).toHaveLength(3);
  });

  test('other day file unlinked before decide throws 503 NOTE_HISTORY_UNAVAILABLE without append', async () => {
    let unlinked = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          const obsFile = path.join(dir, fileName);
          if (!unlinked) {
            unlinked = true;
            const otherDayPath = path.join(dir, '2026-08-01-observations.jsonl');
            fs.unlinkSync(otherDayPath);
          }
          const raw = fs.readFileSync(obsFile);
          return decide([], raw);
        }
      }
    });

    // Seed 2026-08-01 and 2026-08-02
    fs.writeFileSync(path.join(s.obsDir, '2026-08-01-observations.jsonl'), '{"type":"caretaker_note","note":"prior"}\n');
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    await expect(s.service.revise({
      request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1), body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'New edit' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('decide callback detects replay and operation conflict when row is appended during critical section', async () => {
    let decideCount = 0;
    let mockDecide = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          const obsFile = path.join(dir, fileName);
          if (mockDecide) {
            decideCount++;
            if (decideCount === 1) {
              // Emulate concurrent save committing id(2) with matching hash
              const replayRow = {
                type: 'resident_note', version: 1, note_id: id(1), revision_id: id(2), revises: id(1),
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Replay in decide',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:01:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' },
                request_hash: computeRequestHash(crypto, {
                  operation: 'revise',
                  body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Replay in decide' },
                  terrarium_id: 'habitat-1',
                  resident_id: 'res-active',
                  note_id: id(1)
                })
              };
              fs.appendFileSync(obsFile, JSON.stringify(replayRow) + '\n');
            } else if (decideCount === 2) {
              // Emulate concurrent save committing id(3) with different hash
              const conflictRow = {
                type: 'resident_note', version: 1, note_id: id(1), revision_id: id(3), revises: id(2),
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Conflict in decide',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:02:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'c'.repeat(64)
              };
              fs.appendFileSync(obsFile, JSON.stringify(conflictRow) + '\n');
            } else if (decideCount === 3) {
              // Emulate valid v1 row in a quarantined chain (quarantined by corruptingRow)
              const quarantinedRow = {
                type: 'resident_note', version: 1, note_id: id(1), revision_id: id(4), revises: id(2),
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Quarantine in decide',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:03:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' },
                request_hash: computeRequestHash(crypto, {
                  operation: 'revise',
                  body: { operation_id: id(4), context_epoch: s.authority.context_epoch, note: 'Quarantine in decide' },
                  terrarium_id: 'habitat-1',
                  resident_id: 'res-active',
                  note_id: id(1)
                })
              };
              const corruptingRow = {
                type: 'resident_note', version: 99, note_id: id(1), revision_id: id(98), revises: id(4),
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'bad',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:04:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'bad'
              };
              fs.appendFileSync(obsFile, JSON.stringify(quarantinedRow) + '\n' + JSON.stringify(corruptingRow) + '\n');
            }
          }
          const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
          const decision = decide([], raw);
          if (decision?.append) fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
          return decision?.result;
        }
      }
    });

    await s.service.create({
      request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Root note' }
    });
    mockDecide = true;

    // 1. Replay in decide returns replayed: true
    const resReplay = await s.service.revise({
      request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1), body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Replay in decide' }
    });
    expect(resReplay.replayed).toBe(true);

    // 2. Conflict in decide throws 409 NOTE_OPERATION_CONFLICT
    await expect(s.service.revise({
      request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1), body: { operation_id: id(3), context_epoch: s.authority.context_epoch, note: 'Different text than conflictRow' }
    })).rejects.toMatchObject({ code: 'NOTE_OPERATION_CONFLICT', status: 409 });

    // 3. Quarantined replay in decide returns replayed: true and unavailable: true
    const resQuarantine = await s.service.revise({
      request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1), body: { operation_id: id(4), context_epoch: s.authority.context_epoch, note: 'Quarantine in decide' }
    });
    expect(resQuarantine.replayed).toBe(true);
    expect(resQuarantine.item.unavailable).toBe(true);
  });

  test('a new other-day file appearing between scan and decide throws 503 without append', async () => {
    let injected = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          const obsFile = path.join(dir, fileName);
          if (!injected) {
            injected = true;
            // A new other-day file appears between scan and decide
            const newOtherDay = path.join(dir, '2026-08-05-observations.jsonl');
            fs.writeFileSync(newOtherDay, '{"type":"resident_note"}\n');
          }
          const raw = fs.readFileSync(obsFile);
          return decide([], raw);
        }
      }
    });

    // Seed target day 2026-08-02
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'New edit' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('a brand-new target-day file (first note on date with no file) succeeds', async () => {
    const s = setup();
    const newDate = '2026-08-03';
    const newDayFile = path.join(s.obsDir, `${newDate}-observations.jsonl`);
    expect(fs.existsSync(newDayFile)).toBe(false);

    const res = await s.service.create({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(100), context_epoch: s.authority.context_epoch, date: newDate, note: 'First note on new date' }
    });

    expect(res.replayed).toBe(false);
    expect(res.item.note_id).toBe(id(100));
    expect(fs.existsSync(newDayFile)).toBe(true);
  });

  test('unrelated non-canonical entries (.locks/, *.tmp) appearing between scan and decide do not block revise', async () => {
    let injected = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          const obsFile = path.join(dir, fileName);
          if (!injected) {
            injected = true;
            fs.mkdirSync(path.join(dir, '.locks'), { recursive: true });
            fs.writeFileSync(path.join(dir, '.locks', 'enclosure.lock'), 'lock');
            fs.writeFileSync(path.join(dir, 'upload.tmp'), 'temp data');
            fs.writeFileSync(path.join(dir, '2026-08-02.tmp'), 'temp');
          }
          const raw = fs.readFileSync(obsFile);
          const decision = decide([], raw);
          if (decision?.append) fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
          return decision?.result;
        }
      }
    });

    // Seed target day 2026-08-02
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');

    const res = await s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Successful edit despite non-canonical files' }
    });

    expect(res.replayed).toBe(false);
    expect(res.item.note).toBe('Successful edit despite non-canonical files');
  });

  test('entry cap is enforced during re-validation throwing 503 NOTE_SCAN_LIMIT without append', async () => {
    const s = setup({
      limits: { maxEntries: 2 },
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          // Exceed entry cap right before decide runs
          fs.writeFileSync(path.join(dir, 'extra-1.txt'), 'extra');
          fs.writeFileSync(path.join(dir, 'extra-2.txt'), 'extra');
          fs.writeFileSync(path.join(dir, 'extra-3.txt'), 'extra');
          const obsFile = path.join(dir, fileName);
          const raw = fs.readFileSync(obsFile);
          return decide([], raw);
        }
      }
    });

    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Cap test' }
    })).rejects.toMatchObject({ code: 'NOTE_SCAN_LIMIT', status: 503 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('readdirSync throwing non-ENOENT error triggers NOTE_HISTORY_UNAVAILABLE without append', async () => {
    let readdirFailed = false;
    const s = setup({
      fs: {
        ...fs,
        readdirSync: (dir, opts) => {
          if (readdirFailed) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          return fs.readdirSync(dir, opts);
        }
      }
    });

    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');
    const bytesBefore = fs.readFileSync(targetDayFile);

    readdirFailed = true;
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'EACCES test' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

    const bytesAfter = fs.readFileSync(targetDayFile);
    expect(bytesAfter).toEqual(bytesBefore);
  });

  test('observationsDir removed before decide triggers ENOENT in readdirSync and throws NOTE_HISTORY_UNAVAILABLE', async () => {
    let unlinkedDir = false;
    const s = setup({
      lock: async (_dir, fn) => fn(),
      observationLogStore: {
        conditionalAppendObservationEntry: async (dir, fileName, decide) => {
          if (!unlinkedDir) {
            unlinkedDir = true;
            fs.rmSync(dir, { recursive: true, force: true });
          }
          return decide([], Buffer.alloc(0));
        }
      }
    });

    // Seed 2026-08-01 and target 2026-08-02
    fs.writeFileSync(path.join(s.obsDir, '2026-08-01-observations.jsonl'), '{"type":"caretaker_note"}\n');
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');

    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Dir removed test' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });
  });

  test('fs.statSync throwing error on other day file triggers NOTE_HISTORY_UNAVAILABLE', async () => {
    let statFailed = false;
    const s = setup({
      fs: {
        ...fs,
        statSync: (file, opts) => {
          if (statFailed && String(file).includes('2026-08-01')) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          return fs.statSync(file, opts);
        }
      }
    });

    // Seed 2026-08-01 and target 2026-08-02
    fs.writeFileSync(path.join(s.obsDir, '2026-08-01-observations.jsonl'), '{"type":"caretaker_note"}\n');
    const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(targetDayFile, JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Root note',
      source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
    }) + '\n');

    statFailed = true;
    await expect(s.service.revise({
      request: {},
      query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      noteId: id(1),
      body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Stat fail test' }
    })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });
  });
});
