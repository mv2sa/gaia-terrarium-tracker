'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createObservationLogStore } = require('../lib/observation-log-store');
const { computeRequestHash } = require('../lib/resident-note-ledger');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-service-'));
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
  const createInput = (bodyOverrides = {}, queryOverrides = {}) => ({
    request: {},
    query: { terrarium: p.terrariumId, resident_id: 'res-active', ...queryOverrides },
    body: {
      operation_id: id(1),
      context_epoch: authority.context_epoch,
      date: '2026-08-01',
      note: 'Initial keeper note',
      ...bodyOverrides
    }
  });

  return { root, obsDir, p, authority, lifecycle, service, createInput, deps };
}

describe('resident-notes service', () => {
  describe('create and exact replay', () => {
    test('creates note, appends line to date file, and exact replay returns 200 without append', async () => {
      const s = setup();
      const input = s.createInput();

      const created = await s.service.create(input);
      expect(created.replayed).toBe(false);
      expect(created.item).toMatchObject({
        note_id: id(1),
        date: '2026-08-01',
        note: 'Initial keeper note',
        revision_id: id(1),
        source: null,
        created_at: '2026-08-15T12:00:00.000Z',
        updated_at: '2026-08-15T12:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        revisions: [{
          revision_id: id(1),
          note: 'Initial keeper note',
          entered_at: '2026-08-15T12:00:00.000Z',
          actor: { kind: 'keeper', label: 'Keeper' }
        }]
      });

      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      expect(fs.existsSync(dayFile)).toBe(true);
      const lines = fs.readFileSync(dayFile, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      const row = JSON.parse(lines[0]);
      expect(row).toMatchObject({
        type: 'resident_note',
        version: 1,
        note_id: id(1),
        revision_id: id(1),
        revises: null,
        terrarium_id: 'habitat-1',
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Initial keeper note',
        source: null,
        context_epoch: s.authority.context_epoch
      });

      // Exact replay
      const replay = await s.service.create(input);
      expect(replay.replayed).toBe(true);
      expect(replay.item.note_id).toBe(id(1));
      const linesAfterReplay = fs.readFileSync(dayFile, 'utf8').trim().split('\n');
      expect(linesAfterReplay).toHaveLength(1); // No new append
    });

    test('exact replay returns current leaf even after note has been edited', async () => {
      const s = setup();
      const createInput = s.createInput({ operation_id: id(1) });
      await s.service.create(createInput);

      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: {
          operation_id: id(2),
          context_epoch: s.authority.context_epoch,
          revises: id(1),
          note: 'Edited text'
        }
      };
      await s.service.revise(reviseInput);

      // Replay of create operation_id: returns 200 with current leaf item
      const replay = await s.service.create(createInput);
      expect(replay.replayed).toBe(true);
      expect(replay.item.note).toBe('Edited text');
      expect(replay.item.revision_id).toBe(id(2));
      expect(replay.item.revisions).toHaveLength(2);
    });

    test('same operation_id with different body or scope throws 409 NOTE_OPERATION_CONFLICT', async () => {
      const s = setup();
      const input = s.createInput({ operation_id: id(1), note: 'Original note' });
      await s.service.create(input);

      // Same operation_id, different note text
      const conflictInput = s.createInput({ operation_id: id(1), note: 'Tampered note' });
      await expect(s.service.create(conflictInput))
        .rejects.toThrow('NOTE_OPERATION_CONFLICT');

      // Same operation_id in revise with different note text
      const reviseInput1 = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Revision 1' }
      };
      await s.service.revise(reviseInput1);

      const conflictRevise = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Different text' }
      };
      await expect(s.service.revise(conflictRevise))
        .rejects.toThrow('NOTE_OPERATION_CONFLICT');
    });

    test('only a byte-identical replay can omit the epoch, never a fresh create', async () => {
      const s = setup();
      const inputWithoutEpoch = s.createInput({ operation_id: id(10), note: 'Created without epoch' });
      delete inputWithoutEpoch.body.context_epoch;
      await expect(s.service.create(inputWithoutEpoch)).rejects.toMatchObject({ status: 409, code: 'NOTE_EPOCH_CONFLICT' });
      const legacy = { type: 'resident_note', version: 1, note_id: id(10), revision_id: id(10), revises: null,
        terrarium_id: s.p.terrariumId, resident_id: 'res-active', date: '2026-08-01', note: inputWithoutEpoch.body.note,
        source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z', actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: computeRequestHash(crypto, { operation: 'create', body: inputWithoutEpoch.body, terrarium_id: s.p.terrariumId, resident_id: 'res-active' }) };
      const file = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(file, JSON.stringify(legacy) + '\n');
      const replayWithout = await s.service.create(inputWithoutEpoch);
      expect(replayWithout.replayed).toBe(true);
      expect(replayWithout.item).toMatchObject({ unavailable: true, revisions: [{ note: legacy.note }] });

      const inputWithStaleEpoch = s.createInput({ operation_id: id(11), context_epoch: 'stale-epoch-value' });
      await expect(s.service.create(inputWithStaleEpoch)).rejects.toMatchObject({ status: 409, code: 'NOTE_EPOCH_CONFLICT' });
      expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(legacy) + '\n');
    });
  });

  describe('revise and revision conflicts', () => {
    test('revises current leaf and returns updated item with both revisions', async () => {
      const s = setup();
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Initial note' }));

      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: {
          operation_id: id(2),
          context_epoch: s.authority.context_epoch,
          revises: id(1),
          note: 'Revised text'
        }
      };

      const revised = await s.service.revise(reviseInput);
      expect(revised.replayed).toBe(false);
      expect(revised.item).toMatchObject({
        note_id: id(1),
        date: '2026-08-01',
        note: 'Revised text',
        revision_id: id(2),
        created_at: '2026-08-15T12:00:00.000Z',
        updated_at: '2026-08-15T12:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' }
      });
      expect(revised.item.revisions).toHaveLength(2);
      expect(revised.item.revisions[0]).toMatchObject({ revision_id: id(1), note: 'Initial note' });
      expect(revised.item.revisions[1]).toMatchObject({ revision_id: id(2), note: 'Revised text' });

      // Replay of revise returns 200 without append
      const replay = await s.service.revise(reviseInput);
      expect(replay.replayed).toBe(true);
      expect(replay.item.note).toBe('Revised text');
    });

    test('two saves based on the same old leaf both succeed in order into a linear chain', async () => {
      const s = setup();
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Root note' }));

      // Save 1 based on id(1)
      const save1 = await s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Rev 2' }
      });
      expect(save1.replayed).toBe(false);
      expect(save1.item.revision_id).toBe(id(2));

      // Save 2 also based on old leaf id(1) (client had not seen id(2))
      const save2 = await s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(3), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Rev 3' }
      });
      expect(save2.replayed).toBe(false);
      expect(save2.item.revision_id).toBe(id(3));
      expect(save2.item.note).toBe('Rev 3');
      expect(save2.item.revisions).toHaveLength(3);

      // Verify on-disk rows: row 3's revises MUST name row 2's revision_id (id(2)), NOT id(1)
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const lines = fs.readFileSync(dayFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines).toHaveLength(3);
      expect(lines[0].revision_id).toBe(id(1));
      expect(lines[0].revises).toBeNull();
      expect(lines[1].revision_id).toBe(id(2));
      expect(lines[1].revises).toBe(id(1));
      expect(lines[2].revision_id).toBe(id(3));
      expect(lines[2].revises).toBe(id(2));
    });

    test('revising other resident note or non-existent note throws 409 NOTE_REVISION_CONFLICT', async () => {
      const s = setup();
      // Note for res-active
      await s.service.create(s.createInput({ operation_id: id(1) }));

      // res-other attempts to revise res-active's note
      const crossResidentRevise = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-other' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Steal note' }
      };
      await expect(s.service.revise(crossResidentRevise))
        .rejects.toThrow('NOTE_REVISION_CONFLICT');

      // Non-existent note
      const nonExistentRevise = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(99),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, revises: id(99), note: 'Fake note' }
      };
      await expect(s.service.revise(nonExistentRevise))
        .rejects.toThrow('NOTE_REVISION_CONFLICT');
    });

    test('revising with text identical to current text throws 400 NOTE_UNCHANGED', async () => {
      const s = setup();
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Same note' }));

      const unchangedRevise = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: {
          operation_id: id(2),
          context_epoch: s.authority.context_epoch,
          revises: id(1),
          note: 'Same note'
        }
      };
      await expect(s.service.revise(unchangedRevise))
        .rejects.toThrow('NOTE_UNCHANGED');
    });

    test('truly concurrent revisions serialize into one linear chain with no fork', async () => {
      // Preserve mutation serialization without relying on the filesystem lock's
      // bounded polling deadline while the full gate saturates the host.
      const queues = new Map();
      const lock = async (key, work) => {
        const previous = queues.get(key) || Promise.resolve();
        const next = previous.then(work);
        queues.set(key, next.catch(() => {}));
        return next;
      };
      const s = setup({ lock });
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Initial note' }));

      const [res1, res2] = await Promise.all([
        s.service.revise({
          request: {},
          query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
          noteId: id(1),
          body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Concurrent revision A' }
        }),
        s.service.revise({
          request: {},
          query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
          noteId: id(1),
          body: { operation_id: id(3), context_epoch: s.authority.context_epoch, note: 'Concurrent revision B' }
        })
      ]);

      expect(res1.replayed).toBe(false);
      expect(res2.replayed).toBe(false);

      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const lines = fs.readFileSync(dayFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines).toHaveLength(3);
      expect(lines[0].revision_id).toBe(id(1));
      expect(lines[1].revises).toBe(lines[0].revision_id);
      expect(lines[2].revises).toBe(lines[1].revision_id);

      const listRes = await s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' }
      });
      expect(listRes.unavailable).toHaveLength(0);
      expect(listRes.items[0].revisions).toHaveLength(3);
    });

    test('decide callback enforces NOTE_UNCHANGED, quarantine, and skips malformed candidate lines', async () => {
      let reviseDecideCount = 0;
      let mockDecide = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            if (mockDecide) {
              reviseDecideCount++;
              if (reviseDecideCount === 1) {
                const raceRow = {
                  type: 'resident_note', version: 1, note_id: id(1), revision_id: id(90), revises: id(1),
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'Same concurrent',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:01:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'c'.repeat(64)
                };
                fs.appendFileSync(obsFile, JSON.stringify(raceRow) + '\n');
              } else if (reviseDecideCount === 2) {
                fs.appendFileSync(obsFile, '{"type":"resident_note", malformed\n');
                const badRow = {
                  type: 'resident_note', version: 99, note_id: id(1), revision_id: id(91), revises: id(90),
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'bad',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:02:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'bad'
                };
                fs.appendFileSync(obsFile, JSON.stringify(badRow) + '\n');
              }
            }
            const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            const decision = decide([], raw);
            if (decision && decision.append) {
              fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
            }
            return decision?.result;
          }
        }
      });

      await s.service.create(s.createInput({ operation_id: id(1), note: 'Initial' }));
      mockDecide = true;

      // 1. Race to same note triggers NOTE_UNCHANGED in decide
      await expect(s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: s.authority.context_epoch, note: 'Same concurrent' }
      })).rejects.toThrow('NOTE_UNCHANGED');

      // 2. Corrupting chain triggers parsed.error in parseRowsFromDateBuffer and quarantined in decide
      await expect(s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(3), context_epoch: s.authority.context_epoch, note: 'Different text' }
      })).rejects.toThrow('NOTE_REVISION_CONFLICT');
    });
  });

  describe('dates, occupancy, and residents', () => {
    test('future date throws 400 NOTE_FUTURE_DATE', async () => {
      const s = setup(); // now is 2026-08-15
      const input = s.createInput({ date: '2026-08-16' });
      await expect(s.service.create(input)).rejects.toThrow('NOTE_FUTURE_DATE');
    });

    test('date outside occupancy throws 409 NOTE_OUTSIDE_RESIDENCY', async () => {
      const s = setup();
      // res-active occupancy starts at 2026-01-01
      const input = s.createInput({ date: '2025-06-01' });
      await expect(s.service.create(input)).rejects.toThrow('NOTE_OUTSIDE_RESIDENCY');
    });

    test('archived resident accepts note within its historical occupancy period', async () => {
      const s = setup();
      // res-archived occupancy is 2025-01-01 to 2026-01-01
      const input = s.createInput(
        { operation_id: id(10), date: '2025-06-01', note: 'Archived resident care note' },
        { resident_id: 'res-archived' }
      );
      const res = await s.service.create(input);
      expect(res.replayed).toBe(false);
      expect(res.item.date).toBe('2025-06-01');
    });

    test('unknown resident_id throws 404 NOTE_RESIDENT_NOT_FOUND', async () => {
      const s = setup();
      const input = s.createInput({}, { resident_id: 'unknown-resident' });
      await expect(s.service.create(input)).rejects.toThrow('NOTE_RESIDENT_NOT_FOUND');
      await expect(s.service.list(input)).rejects.toThrow('NOTE_RESIDENT_NOT_FOUND');
    });
  });

  describe('quarantined chains', () => {
    test('exact replay of valid persisted revision in a quarantined chain returns committed revision with unavailable: true', async () => {
      const s = setup();
      // First, create valid note 1
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Valid root' }));

      // Now manually corrupt the chain on disk by appending a forked revision or corrupted row
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const forkRow = {
        type: 'resident_note',
        version: 99, // unknown version quarantines chain
        note_id: id(1),
        revision_id: id(2),
        revises: id(1),
        terrarium_id: 'habitat-1',
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Bad version edit',
        source: null,
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-08-15T12:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: 'h-bad'
      };
      fs.appendFileSync(dayFile, JSON.stringify(forkRow) + '\n');

      // Replaying the original create should return 200 with committed revision marked unavailable
      const replay = await s.service.create(s.createInput({ operation_id: id(1), note: 'Valid root' }));
      expect(replay.replayed).toBe(true);
      expect(replay.item).toMatchObject({
        note_id: id(1),
        revision_id: id(1),
        unavailable: true
      });

      // Trying to revise a quarantined chain throws 409 NOTE_REVISION_CONFLICT
      const reviseAttempt = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(3), context_epoch: s.authority.context_epoch, revises: id(1), note: 'Revise quarantined' }
      };
      await expect(s.service.revise(reviseAttempt)).rejects.toThrow('NOTE_REVISION_CONFLICT');
    });
  });

  describe('list endpoint: resident view and date view', () => {
    test('resident view returns notes for specific resident and isolates others', async () => {
      const s = setup();
      // res-active notes on two dates
      await s.service.create(s.createInput({ operation_id: id(1), date: '2026-08-01', note: 'Active note 1' }));
      await s.service.create(s.createInput({ operation_id: id(2), date: '2026-08-02', note: 'Active note 2' }));

      // res-other note on 2026-08-01
      await s.service.create(s.createInput(
        { operation_id: id(3), date: '2026-08-01', note: 'Other note' },
        { resident_id: 'res-other' }
      ));

      const listRes = await s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' }
      });

      expect(listRes.terrarium_id).toBe(s.p.terrariumId);
      expect(listRes.resident_id).toBe('res-active');
      expect(listRes.items).toHaveLength(2);
      expect(listRes.items[0].note_id).toBe(id(2)); // Newest date first
      expect(listRes.items[1].note_id).toBe(id(1));
      expect(listRes.items[0].resident_id).toBeUndefined(); // Omitted in resident view
      expect(listRes.unavailable).toEqual([]);
      expect(listRes.skipped_lines).toBe(0);
    });

    test('date view returns all residents notes for that date with resident_id', async () => {
      const s = setup();
      await s.service.create(s.createInput({ operation_id: id(1), date: '2026-08-01', note: 'Active note 1' }));
      await s.service.create(s.createInput(
        { operation_id: id(2), date: '2026-08-01', note: 'Other note 1' },
        { resident_id: 'res-other' }
      ));
      // Note on another date
      await s.service.create(s.createInput({ operation_id: id(3), date: '2026-08-02', note: 'Active note 2' }));

      const dateRes = await s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId, date: '2026-08-01' }
      });

      expect(dateRes.terrarium_id).toBe(s.p.terrariumId);
      expect(dateRes.date).toBe('2026-08-01');
      expect(dateRes.items).toHaveLength(2);
      expect(dateRes.items[0].resident_id).toBeDefined();
      expect(dateRes.items.map(it => it.resident_id).sort()).toEqual(['res-active', 'res-other']);
    });

    test('providing both resident_id and date throws 400 NOTE_SCOPE_INVALID', async () => {
      const s = setup();
      await expect(s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active', date: '2026-08-01' }
      })).rejects.toThrow('NOTE_SCOPE_INVALID');
    });

    test('providing neither resident_id nor date throws 400 NOTE_SCOPE_REQUIRED', async () => {
      const s = setup();
      await expect(s.service.list({
        request: {},
        query: { terrarium: s.p.terrariumId }
      })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
    });
  });

  describe('auth, concurrency, and locks', () => {
    test('unauthorized request throws 403 NOTE_FORBIDDEN', async () => {
      const s = setup({
        authorize: () => {
          throw Object.assign(new Error('NOTE_FORBIDDEN'), { code: 'NOTE_FORBIDDEN', status: 403 });
        }
      });
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_FORBIDDEN');
    });

    test('restoreBlocked throws 503 NOTE_RESTORE_BLOCKED', async () => {
      const s = setup({ restoreBlocked: () => true });
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_RESTORE_BLOCKED');
      await expect(s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_RESTORE_BLOCKED');
    });

    test('auth revoked inside day-lock decide callback aborts append for create and revise, preserving byte-identical file', async () => {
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

      // 1. Create with revocation inside decide callback
      shouldRevoke = true;
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_FORBIDDEN');
      expect(fs.existsSync(dayFile)).toBe(false); // Nothing appended!

      // 2. Allow create to establish an existing file
      shouldRevoke = false;
      const initial = await s.service.create(s.createInput());
      expect(fs.existsSync(dayFile)).toBe(true);
      const beforeBytes = fs.readFileSync(dayFile);

      // 3. Revise with revocation inside decide callback
      shouldRevoke = true;
      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: initial.item.note_id,
        body: {
          operation_id: id(2),
          context_epoch: s.authority.context_epoch,
          revises: initial.item.revision_id,
          note: 'Revised text that should fail'
        }
      };
      await expect(s.service.revise(reviseInput)).rejects.toThrow('NOTE_FORBIDDEN');
      const afterBytes = fs.readFileSync(dayFile);
      expect(afterBytes).toEqual(beforeBytes); // Byte-identical day file!
    });

    test('exact replay rechecks live scope: scope disappearing during scan rejects replay and returns no note text', async () => {
      const s = setup();
      const initial = await s.service.create(s.createInput({ operation_id: id(10) }));
      expect(initial.replayed).toBe(false);

      let resolveCallCount = 0;
      const sRecheck = setup({
        resolveScope: () => {
          resolveCallCount++;
          // Call 1 & 2 in scopedWrite succeed; call after scanObservations fails
          if (resolveCallCount >= 3) {
            throw Object.assign(new Error('NOTE_TERRARIUM_NOT_FOUND'), { code: 'NOTE_TERRARIUM_NOT_FOUND', status: 404 });
          }
          return s.p;
        }
      });

      let caughtError = null;
      let result = null;
      try {
        result = await sRecheck.service.create(s.createInput({ operation_id: id(10) }));
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).not.toBeNull();
      expect(caughtError.code).toBe('NOTE_TERRARIUM_NOT_FOUND');
      expect(result).toBeNull();
    });

    test('edits validate occupancy: revise rejected with 409 NOTE_OUTSIDE_RESIDENCY when occupancy periods are empty', async () => {
      const s = setup();
      const initial = await s.service.create(s.createInput(
        { operation_id: id(20), date: '2025-06-01' },
        { resident_id: 'res-archived' }
      ));
      const dayFile = path.join(s.obsDir, '2025-06-01-observations.jsonl');
      const beforeBytes = fs.readFileSync(dayFile);

      // Remove res-archived's periods so it has empty occupancy periods
      s.authority.periods = s.authority.periods.filter(p => p.resident_id !== 'res-archived');
      s.authority.context_epoch = contextEpoch(s.authority);
      fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify(s.authority));

      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-archived' },
        noteId: initial.item.note_id,
        body: {
          operation_id: id(21),
          context_epoch: s.authority.context_epoch,
          revises: initial.item.revision_id,
          note: 'Revised text outside occupancy'
        }
      };

      await expect(s.service.revise(reviseInput)).rejects.toThrow('NOTE_OUTSIDE_RESIDENCY');
      const afterBytes = fs.readFileSync(dayFile);
      expect(afterBytes).toEqual(beforeBytes);
    });

    test('exact replay requires valid v1 row: hash-matching version-99 root fails replay with 409 NOTE_OPERATION_CONFLICT', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

      const opId = id(30);
      const createBody = {
        operation_id: opId,
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        note: 'Some note text'
      };
      const matchingHash = computeRequestHash(crypto, {
        operation: 'create',
        body: createBody,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        note_id: null
      });

      const v99Row = {
        type: 'resident_note',
        version: 99,
        note_id: opId,
        revision_id: opId,
        revises: null,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Some note text',
        source: null,
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-08-01T10:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: matchingHash
      };
      fs.writeFileSync(dayFile, JSON.stringify(v99Row) + '\n');

      const createInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: createBody
      };

      await expect(s.service.create(createInput)).rejects.toThrow('NOTE_OPERATION_CONFLICT');
    });

    test('revise executes assertDemoQuota and handles needsSeparator on unterminated day file', async () => {
      let quotaChecked = false;
      const s = setup({
        assertDemoQuota: () => { quotaChecked = true; }
      });
      const initial = await s.service.create(s.createInput({ operation_id: id(80) }));
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const contentWithoutLf = fs.readFileSync(dayFile, 'utf8').trimEnd();
      fs.writeFileSync(dayFile, contentWithoutLf);

      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: initial.item.note_id,
        body: {
          operation_id: id(81),
          context_epoch: s.authority.context_epoch,
          revises: initial.item.revision_id,
          note: 'Revised with demo quota'
        }
      };
      const res = await s.service.revise(reviseInput);
      expect(res.replayed).toBe(false);
      expect(quotaChecked).toBe(true);
    });

    test('create handles needsSeparator when appending to an unterminated file', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(dayFile, '{"unrelated": true}'); // no trailing newline
      const res = await s.service.create(s.createInput({ operation_id: id(82) }));
      expect(res.replayed).toBe(false);
    });

    test('scope changed throws 409 NOTE_SCOPE_CHANGED', async () => {
      let first = true;
      const s = setup({
        resolveScope: () => {
          if (!first) return { ...s.p, notesDir: '/changed/dir' };
          first = false;
          return s.p;
        }
      });
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_SCOPE_CHANGED');
    });

    test('lock busy throws 409 NOTE_LOCK_BUSY', async () => {
      const s = setup({
        lock: async (_file, _work, options) => {
          throw options.busyError();
        }
      });
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_LOCK_BUSY');
    });

    test('invalid or missing query parameters throw 400 NOTE_SCOPE_REQUIRED', async () => {
      const s = setup();
      const validBody = s.createInput().body;
      await expect(s.service.create({ request: {}, query: null, body: validBody })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
      await expect(s.service.create({ request: {}, query: { terrarium: '!invalid!', resident_id: 'r1' }, body: validBody })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
      await expect(s.service.create({ request: {}, query: { terrarium: 'habitat-1', resident_id: '!invalid!' }, body: validBody })).rejects.toThrow('NOTE_SCOPE_REQUIRED');

      await expect(s.service.list({ request: {}, query: { terrarium: 123, resident_id: 'r1' } })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
      await expect(s.service.list({ request: {}, query: { terrarium: 'habitat-1', resident_id: '!invalid!' } })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
    });

    test('weightDateOccupied failure throws 400 NOTE_INVALID_DATE', async () => {
      const s = setup({
        weightDateOccupied: () => {
          throw new Error('DST_GAP');
        }
      });
      await expect(s.service.create(s.createInput())).rejects.toThrow('NOTE_INVALID_DATE');
    });

    test('revise handles stale epoch and exact replay on quarantined chain', async () => {
      const s = setup();
      await s.service.create(s.createInput({ operation_id: id(1), note: 'Root note' }));

      const staleRevise = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(1),
        body: { operation_id: id(2), context_epoch: 'stale-epoch', revises: id(1), note: 'New' }
      };
      await expect(s.service.revise(staleRevise)).rejects.toMatchObject({ status: 409, code: 'NOTE_EPOCH_CONFLICT' });
      staleRevise.body.context_epoch = s.authority.context_epoch;
      const resRevise = await s.service.revise(staleRevise);
      expect(resRevise.replayed).toBe(false);
      expect(resRevise.item.note).toBe('New');

      // Exact replay of staleRevise returns 200 without append
      const replayBeforeQuarantine = await s.service.revise(staleRevise);
      expect(replayBeforeQuarantine.replayed).toBe(true);
      expect(replayBeforeQuarantine.item.note).toBe('New');

      // Corrupt the day file to quarantine the chain
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      fs.appendFileSync(dayFile, JSON.stringify({
        type: 'resident_note', version: 99, note_id: id(1), revision_id: id(3), revises: id(2),
        terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'bad',
        source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'bad'
      }) + '\n');

      // Replay of revise on quarantined chain returns 200 with unavailable: true
      const replay = await s.service.revise(staleRevise);
      expect(replay.replayed).toBe(true);
      expect(replay.item.unavailable).toBe(true);
    });

    test('defaults now() to new Date() when omitted from dependencies', async () => {
      const s = setup({ now: undefined });
      const input = s.createInput({ operation_id: id(50), date: '2026-08-01' });
      // When now is not provided, uses new Date()
      // Make sure the date is in the past compared to real current date (2026-10-01)
      const res = await s.service.create(input);
      expect(res.replayed).toBe(false);
    });

    test('revising a linked note allows up to 16000 bytes of text', async () => {
      const s = setup();
      const source = {
        type: 'caretaker_note',
        date: '2026-08-01',
        timestamp: '2026-08-01T10:00:00.000Z',
        line_sha256: 'a'.repeat(64)
      };
      // Create root linked note directly on disk
      const rootRow = {
        type: 'resident_note',
        version: 1,
        note_id: id(60),
        revision_id: id(60),
        revises: null,
        terrarium_id: 'habitat-1',
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Linked initial note',
        source,
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-08-01T10:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: 'a'.repeat(64)
      };
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(dayFile, JSON.stringify(rootRow) + '\n');

      // Now revise with 6000 bytes (>4000, <=16000)
      const text6000 = 'x'.repeat(6000);
      const reviseInput = {
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: id(60),
        body: {
          operation_id: id(61),
          context_epoch: s.authority.context_epoch,
          revises: id(60),
          note: text6000
        }
      };
      const res = await s.service.revise(reviseInput);
      expect(res.replayed).toBe(false);
      expect(res.item.note).toBe(text6000);
      expect(res.item.source).toEqual(source);
    });

    test('handles demo scope fence on write and read', async () => {
      const demoFenced = jest.fn((_p, work) => work());
      const s = setup({ withDemoFence: demoFenced });
      const demoP = { ...s.p, demo: true };
      const s2 = setup({
        resolveScope: () => demoP,
        withDemoFence: demoFenced
      });

      const createRes = await s2.service.create(s2.createInput({ operation_id: id(70) }));
      expect(createRes.replayed).toBe(false);
      expect(demoFenced).toHaveBeenCalled();

      demoFenced.mockClear();
      const listRes = await s2.service.list({ request: {}, query: { terrarium: demoP.terrariumId, resident_id: 'res-active' } });
      expect(listRes.items).toHaveLength(1);
      expect(demoFenced).toHaveBeenCalled();
    });

    test('rechecks restoreBlocked and scopeChanged at all critical seams', async () => {
      // 1. restoreBlocked after recovery seam in scopedWrite
      let seamCount = 0;
      const s1 = setup({
        restoreBlocked: () => {
          seamCount++;
          return seamCount === 2; // true on second check (after recovery seam)
        }
      });
      await expect(s1.service.create(s1.createInput())).rejects.toThrow('NOTE_RESTORE_BLOCKED');

      // 2. restoreBlocked after scan in create
      let scanCheckCount = 0;
      const s2 = setup({
        restoreBlocked: () => {
          scanCheckCount++;
          return scanCheckCount === 3; // true on third check (after scan)
        }
      });
      await expect(s2.service.create(s2.createInput())).rejects.toThrow('NOTE_RESTORE_BLOCKED');

      // 3. restoreBlocked inside conditionalAppendObservationEntry in create
      let appendCheckCount = 0;
      const s3 = setup({
        restoreBlocked: () => {
          appendCheckCount++;
          return appendCheckCount === 4; // true inside conditionalAppend callback
        }
      });
      await expect(s3.service.create(s3.createInput())).rejects.toThrow('NOTE_RESTORE_BLOCKED');

      // 4. scopeChanged inside conditionalAppend in create
      let scopeCallCount = 0;
      const s4 = setup({
        resolveScope: (_req, terrarium) => {
          scopeCallCount++;
          if (scopeCallCount >= 3) return { ...s4.p, notesDir: '/shifted/dir' };
          return s4.p;
        }
      });
      await expect(s4.service.create(s4.createInput())).rejects.toThrow('NOTE_SCOPE_CHANGED');

      // 5. restoreBlocked after scan in revise
      const baseNote = s1.createInput({ operation_id: id(80) });
      let currentBlocked = false;
      const sRev = setup({
        restoreBlocked: () => (typeof currentBlocked === 'function' ? currentBlocked() : currentBlocked)
      });
      await sRev.service.create(baseNote);

      let revScanCount = 0;
      currentBlocked = () => {
        revScanCount++;
        return revScanCount === 3;
      };
      const reviseInput = {
        request: {},
        query: { terrarium: sRev.p.terrariumId, resident_id: 'res-active' },
        noteId: id(80),
        body: { operation_id: id(81), context_epoch: sRev.authority.context_epoch, revises: id(80), note: 'edit' }
      };
      await expect(sRev.service.revise(reviseInput)).rejects.toThrow('NOTE_RESTORE_BLOCKED');

      // 6. restoreBlocked inside conditionalAppend in revise
      let revAppendCount = 0;
      currentBlocked = () => {
        revAppendCount++;
        return revAppendCount === 4;
      };
      await expect(sRev.service.revise(reviseInput)).rejects.toThrow('NOTE_RESTORE_BLOCKED');

      // 7. scopeChanged inside conditionalAppend in revise
      let revScopeCount = 0;
      let shiftScope = false;
      const sRev3 = setup({
        resolveScope: () => {
          revScopeCount++;
          if (shiftScope && revScopeCount >= 3) return { ...sRev3.p, notesDir: '/shifted/dir' };
          return sRev3.p;
        }
      });
      await sRev3.service.create(baseNote);
      revScopeCount = 0;
      shiftScope = true;
      await expect(sRev3.service.revise(reviseInput)).rejects.toThrow('NOTE_SCOPE_CHANGED');

      // 8. scopeChanged and restoreBlocked in list after scan
      let listScopeCount = 0;
      const sList = setup({
        resolveScope: () => {
          listScopeCount++;
          if (listScopeCount === 2) return { ...sList.p, notesDir: '/shifted/dir' };
          return sList.p;
        }
      });
      await expect(sList.service.list({ request: {}, query: { terrarium: sList.p.terrariumId, resident_id: 'res-active' } }))
        .rejects.toThrow('NOTE_SCOPE_CHANGED');

      let listRestCount = 0;
      const sList2 = setup({
        restoreBlocked: () => {
          listRestCount++;
          return listRestCount === 2;
        }
      });
      await expect(sList2.service.list({ request: {}, query: { terrarium: sList2.p.terrariumId, resident_id: 'res-active' } }))
        .rejects.toThrow('NOTE_RESTORE_BLOCKED');
    });

    test('list with missing query object throws 400 NOTE_SCOPE_REQUIRED', async () => {
      const s = setup();
      await expect(s.service.list({ request: {} })).rejects.toThrow('NOTE_SCOPE_REQUIRED');
    });

    test('orphan unassignable row with valid revision_id prevents UUID reuse without altering day file', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');
      const orphanOpId = id(99);
      // Orphan row with valid revision_id, missing note_id, revises: null
      const orphanRow = {
        type: 'resident_note',
        version: 1,
        revision_id: orphanOpId,
        revises: null,
        note: 'orphan row without note_id',
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-08-01T10:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: 'a'.repeat(64)
      };
      fs.writeFileSync(dayFile, JSON.stringify(orphanRow) + '\n');
      const beforeBytes = fs.readFileSync(dayFile);

      // Attempt to reuse orphanOpId in create
      const input = s.createInput({ operation_id: orphanOpId, date: '2026-08-01', note: 'new note attempting reuse' });
      await expect(s.service.create(input)).rejects.toThrow('NOTE_OPERATION_CONFLICT');

      // Assert byte preservation: day file is completely unchanged
      const afterBytes = fs.readFileSync(dayFile);
      expect(afterBytes).toEqual(beforeBytes);
    });

    test('persisted rows with impossible dates in entered_at are quarantined and cannot replay', async () => {
      const s = setup();
      const dayFile = path.join(s.obsDir, '2026-08-01-observations.jsonl');

      // 1. Root row with impossible date 2026-02-30 in entered_at
      const rootOpId = id(101);
      const rootCreateBody = {
        operation_id: rootOpId,
        context_epoch: s.authority.context_epoch,
        date: '2026-08-01',
        note: 'Root note text'
      };
      const rootHash = computeRequestHash(crypto, {
        operation: 'create',
        body: rootCreateBody,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        note_id: null
      });
      const badRoot = {
        type: 'resident_note',
        version: 1,
        note_id: rootOpId,
        revision_id: rootOpId,
        revises: null,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Root note text',
        source: null,
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-02-30T12:00:00.000Z', // impossible date
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: rootHash
      };
      fs.writeFileSync(dayFile, JSON.stringify(badRoot) + '\n');

      await expect(s.service.create({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: rootCreateBody
      })).rejects.toThrow('NOTE_OPERATION_CONFLICT');

      const listRes = await s.service.list({ request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' } });
      expect(listRes.items).toHaveLength(0);
      expect(listRes.unavailable).toEqual([{ note_id: rootOpId, date: '2026-08-01' }]);

      // 2. Edit row with impossible date 2026-02-30 in entered_at
      const editOpId = id(102);
      const editReviseBody = {
        operation_id: editOpId,
        context_epoch: s.authority.context_epoch,
        revises: rootOpId,
        note: 'Edit text'
      };
      const editHash = computeRequestHash(crypto, {
        operation: 'revise',
        body: editReviseBody,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        note_id: rootOpId
      });
      const badEdit = {
        type: 'resident_note',
        version: 1,
        note_id: rootOpId,
        revision_id: editOpId,
        revises: rootOpId,
        terrarium_id: s.p.terrariumId,
        resident_id: 'res-active',
        date: '2026-08-01',
        note: 'Edit text',
        source: null,
        context_epoch: s.authority.context_epoch,
        entered_at: '2026-02-30T12:00:00.000Z', // impossible date
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: editHash
      };
      // Append the bad edit
      fs.appendFileSync(dayFile, JSON.stringify(badEdit) + '\n');

      await expect(s.service.revise({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        noteId: rootOpId,
        body: editReviseBody
      })).rejects.toThrow('NOTE_OPERATION_CONFLICT');
    });
  });
});
