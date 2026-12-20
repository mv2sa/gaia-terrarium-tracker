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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'root-integrity-'));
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

describe('resident-notes create and link append-time decide integrity', () => {
  test.each(['list', 'create'])('a replacement between the %s scan and final decision cannot acquire earlier data', async operation => {
    let reads = 0;
    const s = setup({ loadAuthority: () => {
      if (++reads === 1) return s.authority;
      const replacement = { ...s.authority, residents: s.authority.residents.map(row => ({ ...row, name: 'Replacement' })) };
      return { ...replacement, context_epoch: contextEpoch(replacement) };
    } });
    const input = { request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
      body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Earlier authority' } };
    const file = path.join(s.obsDir, '2026-08-02-observations.jsonl');
    const before = Buffer.from('preserved line\r\n');
    fs.writeFileSync(file, before);
    await expect(s.service[operation](input)).rejects.toMatchObject({ status: 409, code: 'NOTE_EPOCH_CONFLICT' });
    expect(fs.readFileSync(file)).toEqual(before);
  });

  describe('create decide integrity', () => {
    test('(a) a new other-day file appearing between scan and decide reserves operation_id throws 503 without append', async () => {
      let injected = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            if (!injected) {
              injected = true;
              // A new other-day file appears between scan and decide
              const newOtherDay = path.join(dir, '2026-08-01-observations.jsonl');
              fs.writeFileSync(newOtherDay, JSON.stringify({
                type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'Other day root',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
              }) + '\n');
            }
            const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            return decide([], raw);
          }
        }
      });

      const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      fs.writeFileSync(targetDayFile, '{"type":"photo","file":"initial.jpg"}\n');
      const bytesBefore = fs.readFileSync(targetDayFile);

      await expect(s.service.create({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: { operation_id: id(1), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Target create note' }
      })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

      const bytesAfter = fs.readFileSync(targetDayFile);
      expect(bytesAfter).toEqual(bytesBefore);
    });

    test('(b) target day fresh raw buffer already holds operation_id: 200 on same hash, 409 on different hash, without append', async () => {
      let decideCount = 0;
      let mockDecide = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            let raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            if (mockDecide) {
              decideCount++;
              if (decideCount === 1) {
                // Emulate concurrent save committing id(10) with matching hash
                const replayRow = {
                  type: 'resident_note', version: 1, note_id: id(10), revision_id: id(10), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Replay in create',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:01:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' },
                  request_hash: computeRequestHash(crypto, {
                    operation: 'create',
                    body: { operation_id: id(10), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Replay in create' },
                    terrarium_id: 'habitat-1',
                    resident_id: 'res-active',
                    note_id: null
                  })
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(replayRow) + '\n')]);
              } else if (decideCount === 2) {
                // Emulate concurrent save committing id(11) with different hash
                const conflictRow = {
                  type: 'resident_note', version: 1, note_id: id(11), revision_id: id(11), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Conflict in create',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:02:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'd'.repeat(64)
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(conflictRow) + '\n')]);
              } else if (decideCount === 3) {
                // Emulate quarantined replay in create
                const quarantinedRow = {
                  type: 'resident_note', version: 1, note_id: id(12), revision_id: id(12), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Quarantine in create',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:03:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' },
                  request_hash: computeRequestHash(crypto, {
                    operation: 'create',
                    body: { operation_id: id(12), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Quarantine in create' },
                    terrarium_id: 'habitat-1',
                    resident_id: 'res-active',
                    note_id: null
                  })
                };
                const corruptingRow = {
                  type: 'resident_note', version: 99, note_id: id(12), revision_id: id(98), revises: id(12),
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'bad',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:04:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'bad'
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(quarantinedRow) + '\n' + JSON.stringify(corruptingRow) + '\n')]);
              }
            }
            const decision = decide([], raw);
            if (decision?.append) fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
            return decision?.result;
          }
        }
      });

      const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      fs.writeFileSync(targetDayFile, '{"type":"photo","file":"p.jpg"}\n');
      mockDecide = true;

      // 1. Same hash -> 200 replay, no append
      const bytesBefore1 = fs.readFileSync(targetDayFile);
      const resReplay = await s.service.create({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: { operation_id: id(10), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Replay in create' }
      });
      expect(resReplay.replayed).toBe(true);
      expect(resReplay.item.note_id).toBe(id(10));
      expect(fs.readFileSync(targetDayFile)).toEqual(bytesBefore1);

      // 2. Different hash -> 409 NOTE_OPERATION_CONFLICT, no append
      const bytesBefore2 = fs.readFileSync(targetDayFile);
      await expect(s.service.create({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: { operation_id: id(11), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Different note than conflictRow' }
      })).rejects.toMatchObject({ code: 'NOTE_OPERATION_CONFLICT', status: 409 });
      const bytesAfter2 = fs.readFileSync(targetDayFile);
      expect(bytesAfter2).toEqual(bytesBefore2);

      // 3. Quarantined replay in create returns replayed: true and unavailable: true
      const bytesBefore3 = fs.readFileSync(targetDayFile);
      const resQuarantine = await s.service.create({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: { operation_id: id(12), context_epoch: s.authority.context_epoch, date: '2026-08-02', note: 'Quarantine in create' }
      });
      expect(resQuarantine.replayed).toBe(true);
      expect(resQuarantine.item.unavailable).toBe(true);
      expect(fs.readFileSync(targetDayFile)).toEqual(bytesBefore3);
    });
  });

  describe('link decide integrity', () => {
    test('(a) a new other-day file appearing between scan and decide reserves operation_id throws 503 without append', async () => {
      let injected = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            if (!injected) {
              injected = true;
              const newOtherDay = path.join(dir, '2026-08-01-observations.jsonl');
              fs.writeFileSync(newOtherDay, JSON.stringify({
                type: 'resident_note', version: 1, note_id: id(2), revision_id: id(2), revises: null,
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-01', note: 'Other day root',
                source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:00:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64)
              }) + '\n');
            }
            const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            return decide([], raw);
          }
        }
      });

      const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-02T10:00:00.000Z', note: 'Sample caretaker note' }));
      fs.writeFileSync(targetDayFile, Buffer.concat([line, Buffer.from('\n')]));
      const lineHash = crypto.createHash('sha256').update(line).digest('hex');
      const bytesBefore = fs.readFileSync(targetDayFile);

      await expect(s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(2),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: lineHash
        }
      })).rejects.toMatchObject({ code: 'NOTE_HISTORY_UNAVAILABLE', status: 503 });

      const bytesAfter = fs.readFileSync(targetDayFile);
      expect(bytesAfter).toEqual(bytesBefore);
    });

    test('(b) target day fresh raw buffer already holds operation_id: 200 on same hash, 409 on different hash, without append', async () => {
      let decideCount = 0;
      let mockDecide = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            let raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            if (mockDecide) {
              decideCount++;
              if (decideCount === 1) {
                // Emulate concurrent save committing id(20) with matching hash
                const replayRow = {
                  type: 'resident_note', version: 1, note_id: id(20), revision_id: id(20), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Sample caretaker note',
                  source: {
                    type: 'caretaker_note', date: '2026-08-02', timestamp: '2026-08-02T10:00:00.000Z', line_sha256: lineHash
                  },
                  context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:01:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' },
                  request_hash: computeRequestHash(crypto, {
                    operation: 'link',
                    body: {
                      operation_id: id(20),
                      context_epoch: s.authority.context_epoch,
                      date: '2026-08-02',
                      source_timestamp: '2026-08-02T10:00:00.000Z',
                      source_line_sha256: lineHash
                    },
                    terrarium_id: 'habitat-1',
                    resident_id: 'res-active',
                    note_id: null
                  })
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(replayRow) + '\n')]);
              } else if (decideCount === 2) {
                // Emulate concurrent save committing id(21) with different hash
                const conflictRow = {
                  type: 'resident_note', version: 1, note_id: id(21), revision_id: id(21), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Conflict in link',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:02:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'e'.repeat(64)
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(conflictRow) + '\n')]);
              } else if (decideCount === 3) {
                // Emulate quarantined replay in link
                const quarantinedRow = {
                  type: 'resident_note', version: 1, note_id: id(22), revision_id: id(22), revises: null,
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Sample caretaker note',
                  source: {
                    type: 'caretaker_note', date: '2026-08-02', timestamp: '2026-08-02T10:00:00.000Z', line_sha256: lineHash
                  },
                  context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:03:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' },
                  request_hash: computeRequestHash(crypto, {
                    operation: 'link',
                    body: {
                      operation_id: id(22),
                      context_epoch: s.authority.context_epoch,
                      date: '2026-08-02',
                      source_timestamp: '2026-08-02T10:00:00.000Z',
                      source_line_sha256: lineHash
                    },
                    terrarium_id: 'habitat-1',
                    resident_id: 'res-active',
                    note_id: null
                  })
                };
                const corruptingRow = {
                  type: 'resident_note', version: 99, note_id: id(22), revision_id: id(97), revises: id(22),
                  terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'bad',
                  source: null, context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:04:00.000Z',
                  actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'bad'
                };
                raw = Buffer.concat([raw, Buffer.from(JSON.stringify(quarantinedRow) + '\n' + JSON.stringify(corruptingRow) + '\n')]);
              }
            }
            const decision = decide([], raw);
            if (decision?.append) fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
            return decision?.result;
          }
        }
      });

      const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-02T10:00:00.000Z', note: 'Sample caretaker note' }));
      fs.writeFileSync(targetDayFile, Buffer.concat([line, Buffer.from('\n')]));
      const lineHash = crypto.createHash('sha256').update(line).digest('hex');
      mockDecide = true;

      // 1. Same hash -> 200 replay, no append
      const bytesBefore1 = fs.readFileSync(targetDayFile);
      const resReplay = await s.service.link({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(20),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: lineHash
        }
      });
      expect(resReplay.replayed).toBe(true);
      expect(resReplay.item.note_id).toBe(id(20));
      expect(fs.readFileSync(targetDayFile)).toEqual(bytesBefore1);

      // 2. Different hash -> 409 NOTE_OPERATION_CONFLICT, no append
      const bytesBefore2 = fs.readFileSync(targetDayFile);
      await expect(s.service.link({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(21),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: 'f'.repeat(64)
        }
      })).rejects.toMatchObject({ code: 'NOTE_OPERATION_CONFLICT', status: 409 });
      const bytesAfter2 = fs.readFileSync(targetDayFile);
      expect(bytesAfter2).toEqual(bytesBefore2);

      // 3. Quarantined replay in link returns replayed: true and unavailable: true
      const bytesBefore3 = fs.readFileSync(targetDayFile);
      const resQuarantine = await s.service.link({
        request: {}, query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(22),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: lineHash
        }
      });
      expect(resQuarantine.replayed).toBe(true);
      expect(resQuarantine.item.unavailable).toBe(true);
      expect(fs.readFileSync(targetDayFile)).toEqual(bytesBefore3);
    });

    test('(c) duplicate linked root for same source and resident in fresh buffer throws 409 NOTE_ALREADY_LINKED without append', async () => {
      let injected = false;
      const s = setup({
        lock: async (_dir, fn) => fn(),
        observationLogStore: {
          conditionalAppendObservationEntry: async (dir, fileName, decide) => {
            const obsFile = path.join(dir, fileName);
            let raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
            if (!injected) {
              injected = true;
              // Another concurrent save linked the exact same caretaker note source
              const duplicateLinkRow = {
                type: 'resident_note', version: 1, note_id: id(30), revision_id: id(30), revises: null,
                terrarium_id: 'habitat-1', resident_id: 'res-active', date: '2026-08-02', note: 'Sample caretaker note',
                source: {
                  type: 'caretaker_note', date: '2026-08-02', timestamp: '2026-08-02T10:00:00.000Z', line_sha256: lineHash
                },
                context_epoch: s.authority.context_epoch, entered_at: '2026-08-15T12:01:00.000Z',
                actor: { kind: 'keeper', label: 'Keeper' }, request_hash: '1'.repeat(64)
              };
              raw = Buffer.concat([raw, Buffer.from(JSON.stringify(duplicateLinkRow) + '\n')]);
            }
            const decision = decide([], raw);
            if (decision?.append) fs.appendFileSync(obsFile, JSON.stringify(decision.append) + '\n');
            return decision?.result;
          }
        }
      });

      const targetDayFile = path.join(s.obsDir, '2026-08-02-observations.jsonl');
      const line = Buffer.from(JSON.stringify({ type: 'caretaker_note', timestamp: '2026-08-02T10:00:00.000Z', note: 'Sample caretaker note' }));
      fs.writeFileSync(targetDayFile, Buffer.concat([line, Buffer.from('\n')]));
      const lineHash = crypto.createHash('sha256').update(line).digest('hex');
      const bytesBefore = fs.readFileSync(targetDayFile);

      await expect(s.service.link({
        request: {},
        query: { terrarium: s.p.terrariumId, resident_id: 'res-active' },
        body: {
          operation_id: id(31),
          context_epoch: s.authority.context_epoch,
          date: '2026-08-02',
          source_timestamp: '2026-08-02T10:00:00.000Z',
          source_line_sha256: lineHash
        }
      })).rejects.toMatchObject({ code: 'NOTE_ALREADY_LINKED', status: 409 });

      const bytesAfter = fs.readFileSync(targetDayFile);
      expect(bytesAfter).toEqual(bytesBefore);
    });
  });
});
