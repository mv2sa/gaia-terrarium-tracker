'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  INCLUDED_TABLES, seedFragments, stageDelta, getTableColumnMapping, computeWitnessDigest
} = require('../tools/blue-whale/bw-c20-source-proof/fragments');
const { reconstructPoint } = require('../tools/blue-whale/bw-c20-source-proof/reconstruct');
const { captureJsonlDelta } = require('../tools/blue-whale/bw-c20-source-proof/jsonl');

// Component codec/admission fixtures, not a V10 semantic-closure or production-writer proof.
function eventCells(sequence = '1') {
  return getTableColumnMapping('sensor_events').columns.map(column => {
    if (column.name === 'event_rowid') return ['I', (9007199254740992n + BigInt(sequence)).toString()];
    if (column.name === 'sequence') return ['I', sequence];
    if (!column.notnull) return ['N'];
    return column.type === 'INTEGER' ? ['I', '1'] : ['T', Buffer.from(column.name).toString('base64')];
  });
}

describe('BW-C20 fragment admission regression evidence', () => {
  let root, projection, archive, context;
  const obsRelative = 'N/terra/observations/fixture-observations.jsonl';
  function write(relative, bytes) {
    const file = path.join(projection, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { mode: 0o600 });
  }
  function seed() { return seedFragments({ projectionDir: projection, targetDir: archive, context }); }
  function options(parent) {
    return { targetDir: archive, parentPoint: parent.point, context, state: parent.captureState || parent.nextState,
      witness: { version: 1, ...context, cut: { ordinal: parent.point.cut.ordinal + 1, parentOrdinal: parent.point.cut.ordinal } } };
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-integrity-'));
    projection = path.join(root, 'projection');
    archive = path.join(root, 'archive');
    context = { incarnation: 'component-fixture', specDigest: 'a'.repeat(64), schemaDigest: 'b'.repeat(64), filterDigest: 'c'.repeat(64) };
    for (const table of INCLUDED_TABLES) write(`sensor-authority/${table}.jsonl`, table === 'sensor_events' ? JSON.stringify(eventCells()) + '\n' : '');
    write('care/example.jsonl', '{}\n');
    write('N/keeper-continuity/events.json', '{}');
    write('R/terra/example.json', '{}');
    write(obsRelative, '{}\n');
  });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });

  test('EOF-only supersession removes a completed candidate in actual reconstruction', () => {
    const prefix = '{}\n';
    const partial = '{"resident_sighted": true, "resident_notes": "unconfirmed blur';
    write(obsRelative, prefix + partial);
    const s = seed();
    fs.appendFileSync(path.join(projection, obsRelative), '", "timestamp": "2026-10-01T08:05:00.000Z"}\n');
    const delta = captureJsonlDelta({ sourceFile: path.join(projection, obsRelative), state: s.captureState.jsonlStates[obsRelative] });
    expect(delta.fragments).toHaveLength(0);
    expect(delta.supersedesEOF).toBeTruthy();
    const p = stageDelta({ ...options(s), fileChanges: { [obsRelative]: delta } });
    const restored = path.join(root, 'restored');
    reconstructPoint({ archiveDir: archive, pointId: p.pointId, targetDir: restored });
    expect(fs.readFileSync(path.join(restored, obsRelative), 'utf8')).toBe(prefix);
  });

  test.each(['hash', 'size'])('caller fragment %s cannot redirect authoritative bytes', field => {
    const s = seed();
    const fragment = { bytes: Buffer.from('new\n'), [field]: field === 'hash' ? '0'.repeat(64) : 99 };
    expect(() => stageDelta({ ...options(s), fileChanges: { 'care/example.jsonl': { fragments: [fragment] } } })).toThrow(/metadata does not match/);
  });

  test.each(['noncanonical-integer', 'wrong-tag', 'width', 'unsafe-number'])('typed keys/cells reject %s', kind => {
    const s = seed();
    const cells = eventCells('2');
    const key = { producer_id: 'producer_id', generation_id: 'generation_id', sequence: '2' };
    if (kind === 'noncanonical-integer') cells[3] = ['I', '02'];
    if (kind === 'wrong-tag') cells[3] = ['T', Buffer.from('2').toString('base64')];
    if (kind === 'width') cells.pop();
    if (kind === 'unsafe-number') key.sequence = Number.MAX_SAFE_INTEGER + 1;
    expect(() => stageDelta({ ...options(s), tableChanges: { sensor_events: [{ operation: 'insert', key, cells }] } })).toThrow();
  });

  test('duplicate insert, missing update and missing delete fail reconstruction', () => {
    const s = seed();
    for (const [operation, sequence] of [['insert', '1'], ['update', '2'], ['delete', '3']]) {
      const cells = eventCells(sequence);
      const changed = stageDelta({ ...options(s), witness: { ...options(s).witness, operationCase: operation },
        tableChanges: { sensor_events: [{ operation, cells }] } });
      expect(() => reconstructPoint({ archiveDir: archive, pointId: changed.pointId, targetDir: path.join(root, 'bad-' + operation) })).toThrow();
      // Use a fresh archive for each alternative branch, never repair a point by rewriting its index.
      archive = path.join(root, 'archive-' + operation);
      const newSeed = seed();
      s.point = newSeed.point;
      s.captureState = newSeed.captureState;
    }
  });

  test.each(['sensor-authority/sensor_events.jsonl', 'media/extra.png', 'care/../R/terra/example.json'])('application namespace rejects %s', relative => {
    const s = seed();
    expect(() => stageDelta({ ...options(s), fileChanges: { [relative]: { operation: 'replace', bytes: Buffer.from('bad') } } })).toThrow();
  });

  test('symlinked roots and existing nonempty destinations cannot be overwritten', () => {
    const s = seed();
    const external = path.join(root, 'external');
    fs.mkdirSync(external, { mode: 0o700 });
    const link = path.join(root, 'link');
    fs.symlinkSync(external, link);
    expect(() => reconstructPoint({ archiveDir: archive, pointId: s.pointId, targetDir: path.join(link, 'restore') })).toThrow(/Symlink/);
    fs.writeFileSync(path.join(external, 'untouched'), 'keep');
    expect(() => reconstructPoint({ archiveDir: archive, pointId: s.pointId, targetDir: external })).toThrow(/empty/);
    expect(fs.readFileSync(path.join(external, 'untouched'), 'utf8')).toBe('keep');
    fs.symlinkSync(path.join(root, 'absent'), path.join(root, 'dangling'));
    expect(() => seedFragments({ projectionDir: projection, targetDir: path.join(root, 'dangling'), context })).toThrow(/Symlink/);
  });

  test('corrupt admission index and tampered replay objects fail closed', () => {
    const s = seed();
    const delta = stageDelta({ ...options(s), tableChanges: { sensor_events: [{ operation: 'insert', cells: eventCells('2') }] } });
    const fragment = path.join(archive, 'fragments', delta.point.newFragments[0] + '.fragment');
    fs.writeFileSync(fragment, 'corrupt');
    expect(() => stageDelta({ ...options(s), tableChanges: { sensor_events: [{ operation: 'insert', cells: eventCells('2') }] } })).toThrow(/Replay object changed/);
    fs.writeFileSync(path.join(archive, 'points/admission-index.json'), '{');
    expect(() => stageDelta(options(s))).toThrow();
  });

  test('self-asserted witness digests and non-integer cut ordinals are rejected', () => {
    const s = seed();
    const settings = options(s);
    const valid = computeWitnessDigest(settings.witness);
    expect(() => stageDelta({ ...settings, witness: { ...settings.witness, digest: valid, changedField: true } })).toThrow(/digest/);
    for (const ordinal of [NaN, 0.5, -1, 3]) {
      expect(() => stageDelta({ ...settings, witness: { ...settings.witness, cut: { ordinal, parentOrdinal: 0 } } })).toThrow();
    }
  });

  test('completed prefix fragments cannot be removed by a fabricated EOF supersession', () => {
    const s = seed();
    const trailing = s.point.baseFiles[obsRelative].at(-1);
    expect(trailing.isEof).toBe(false);
    expect(() => stageDelta({ ...options(s), fileChanges: {
      [obsRelative]: { category: 'observations', operation: 'append', fragments: [], supersedesEOF: trailing.hash }
    } })).toThrow(expect.objectContaining({ code: 'STALE_SUPERSEDES_EOF' }));
  });

  test('a descriptor left by failed publication is neither restorable nor a valid basis', () => {
    const s = seed();
    const originalRename = fs.renameSync;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(archive, 'points/admission-index.json')) throw new Error('injected publication failure');
      return originalRename(from, to);
    });
    try {
      expect(() => stageDelta({ ...options(s), tableChanges: { sensor_events: [{ operation: 'insert', cells: eventCells('2') }] } })).toThrow(/publication failure/);
    } finally { rename.mockRestore(); }
    const orphanFile = fs.readdirSync(path.join(archive, 'points')).find(name => /^[0-9a-f]{64}\.json$/.test(name) && name !== s.pointId + '.json');
    expect(orphanFile).toBeTruthy();
    const orphan = JSON.parse(fs.readFileSync(path.join(archive, 'points', orphanFile)));
    expect(() => reconstructPoint({ archiveDir: archive, pointId: orphan.pointId, targetDir: path.join(root, 'orphan-restore') })).toThrow(/admitted/);
    expect(() => stageDelta({ ...options({ point: orphan }), state: s.captureState })).toThrow(/admitted/);
  });
});
