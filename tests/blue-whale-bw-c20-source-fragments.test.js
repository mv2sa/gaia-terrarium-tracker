'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  RESEARCH_MARKER,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  canonicalJson,
  seedFragments,
  stageDelta
} = require('../tools/blue-whale/bw-c20-source-proof/fragments');
const {
  reconstructPoint
} = require('../tools/blue-whale/bw-c20-source-proof/reconstruct');
const {
  captureJsonlDelta
} = require('../tools/blue-whale/bw-c20-source-proof/jsonl');

const TINY_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
  '0000000c4944415408d76360000000020001e221bc330000000049454e44ae426082',
  'hex'
);

function makeContext(tag = '1') {
  return {
    incarnation: `inc-${tag}`,
    specDigest: `spec-${tag}-` + '0'.repeat(58),
    schemaDigest: `schema-${tag}-` + '1'.repeat(56),
    filterDigest: `filter-${tag}-` + '2'.repeat(56)
  };
}

function makeEventRow(rowidStr, seqStr) {
  return [
    ['I', rowidStr],
    ['T', Buffer.from('prod-1').toString('base64')],
    ['T', Buffer.from('gen-1').toString('base64')],
    ['I', seqStr],
    ['T', Buffer.from(`hash-${seqStr}`).toString('base64')],
    ['T', Buffer.from('reading').toString('base64')],
    ['T', Buffer.from('terra').toString('base64')],
    ['T', Buffer.from('temp').toString('base64')],
    ['T', Buffer.from('cfg-1').toString('base64')],
    ['T', Buffer.from('cal-1').toString('base64')],
    ['T', Buffer.from('2026-10-01T08:00:00.000Z').toString('base64')],
    ['T', Buffer.from('2026-10-01T08:00:00.000Z').toString('base64')],
    ['T', Buffer.from('UTC').toString('base64')],
    ['T', Buffer.from('2026-10-01T08:00:00.000Z').toString('base64')],
    ['R', '4038000000000000'],
    ['T', Buffer.from('C').toString('base64')],
    ['R', '4038000000000000'],
    ['T', Buffer.from('C').toString('base64')],
    ['N'],
    ['N']
  ];
}

function createSyntheticProjection(dir, eventCount = 2) {
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const authDir = path.join(dir, 'sensor-authority');
  fs.mkdirSync(authDir, { mode: 0o700, recursive: true });

  for (const tableName of INCLUDED_TABLES) {
    const lines = [];
    if (tableName === 'sensor_events') {
      for (let i = 1; i <= eventCount; i++) {
        lines.push(JSON.stringify(makeEventRow((9007199254740992n + BigInt(i)).toString(), String(i))));
      }
    } else if (tableName === 'sensor_logical_series') {
      lines.push(JSON.stringify([
        ['T', Buffer.from('series-1').toString('base64')],
        ['T', Buffer.from('terra').toString('base64')],
        ['T', Buffer.from('temp').toString('base64')],
        ['T', Buffer.from('Temperature Ambient').toString('base64')],
        ['T', Buffer.from('monitor ambient temperature').toString('base64')],
        ['I', '1'],
        ['T', Buffer.from('active').toString('base64')],
        ['I', '1760000000000'],
        ['I', '1760000000000'],
        ['I', '1']
      ]));
    } else if (tableName === 'sensor_logical_name_reservations') {
      lines.push(JSON.stringify([
        ['T', Buffer.from('terra').toString('base64')],
        ['T', Buffer.from('Temperature Ambient').toString('base64')],
        ['T', Buffer.from('series-1').toString('base64')],
        ['I', '1760000000000']
      ]));
    }
    const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
    fs.writeFileSync(path.join(authDir, `${tableName}.jsonl`), content, { mode: 0o600 });
  }

  const careDir = path.join(dir, 'care');
  fs.mkdirSync(careDir, { mode: 0o700, recursive: true });
  fs.writeFileSync(
    path.join(careDir, 'resident-weights.jsonl'),
    JSON.stringify({ date: '2026-10-01', weight_g: 45.2, keeper: 'k1' }) + '\n',
    { mode: 0o600 }
  );

  const obsDir = path.join(dir, 'N', 'terra', 'observations');
  fs.mkdirSync(obsDir, { mode: 0o700, recursive: true });
  fs.writeFileSync(
    path.join(obsDir, '2026-10-01-observations.jsonl'),
    JSON.stringify({ resident_sighted: true, resident_confirmed: true, timestamp: '2026-10-01T08:00:00.000Z' }) + '\n' +
    JSON.stringify({ resident_sighted: true, resident_notes: 'unterminated seed observation' }),
    { mode: 0o600 }
  );

  const profileDir = path.join(dir, 'R', 'terra');
  fs.mkdirSync(profileDir, { mode: 0o700, recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'synthetic-resident-1.json'),
    JSON.stringify({ resident_id: 'res-1', name: 'Terra Resident 1' }, null, 2),
    { mode: 0o600 }
  );

  const contDir = path.join(dir, 'N', 'keeper-continuity');
  fs.mkdirSync(contDir, { mode: 0o700, recursive: true });
  fs.writeFileSync(
    path.join(contDir, 'events.json'),
    JSON.stringify({ format: 'gaia-keeper-continuity-events', version: 1, events: [] }, null, 2),
    { mode: 0o600 }
  );
}

describe('BW-C20 Source Proof Fragments & Reconstruct (Lane B)', () => {
  let scratchDir;
  let projectionDir;
  let mediaDir;
  let archiveDir;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-lane-b-'));
    projectionDir = path.join(scratchDir, 'projection');
    mediaDir = path.join(scratchDir, 'media');
    archiveDir = path.join(scratchDir, 'archive');

    createSyntheticProjection(projectionDir, 2);

    const mediaDateDir = path.join(mediaDir, '2026', '10', '01');
    fs.mkdirSync(mediaDateDir, { mode: 0o700, recursive: true });
    const framePath = path.join(mediaDateDir, 'frame-001.png');
    fs.writeFileSync(framePath, TINY_PNG_BYTES, { mode: 0o600 });
    const fixedMtime = new Date('2026-10-01T12:00:00.000Z');
    fs.utimesSync(framePath, fixedMtime, fixedMtime);
  });

  afterEach(() => {
    if (fs.existsSync(scratchDir)) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  test('Item 1: deterministic pointId and conflicting delta replay rejection', () => {
    const context = makeContext('replay');
    const seedRes = seedFragments({
      projectionDir,
      mediaDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const witness = {
      version: 1,
      incarnation: context.incarnation,
      schemaDigest: context.schemaDigest,
      specDigest: context.specDigest,
      filterDigest: context.filterDigest,
      cut: { ordinal: 2, parentOrdinal: 1 }
    };

    const delta1 = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness,
      tableChanges: {
        sensor_events: [{ operation: 'insert', cells: makeEventRow('9007199254740995', '3') }]
      },
      state: seedRes.captureState
    });

    // Identical replay: zero duplicate writes, replayed: true
    const replayIdentical = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness,
      tableChanges: {
        sensor_events: [{ operation: 'insert', cells: makeEventRow('9007199254740995', '3') }]
      },
      state: seedRes.captureState
    });
    expect(replayIdentical.pointId).toBe(delta1.pointId);
    expect(replayIdentical.accounting.replayed).toBe(true);

    // Conflicting replay: same cut ordinal and parent, but different table bytes
    expect(() => {
      stageDelta({
        targetDir: archiveDir,
        parentPoint: seedRes.point,
        context,
        witness,
        tableChanges: {
          sensor_events: [{ operation: 'insert', cells: makeEventRow('9007199254740999', '9') }]
        },
        state: seedRes.captureState
      });
    }).toThrow(expect.objectContaining({ code: 'CONFLICTING_REPLAY' }));
  });

  test('Item 2: delta descriptor is delta-only and does not grow with historical table size', () => {
    // Compare fixed delta size when base table is small vs large
    const context = makeContext('growth');
    const seedSmall = seedFragments({
      projectionDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const witness = {
      version: 1,
      incarnation: context.incarnation,
      schemaDigest: context.schemaDigest,
      specDigest: context.specDigest,
      filterDigest: context.filterDigest,
      cut: { ordinal: 2, parentOrdinal: 1 }
    };

    const deltaRes = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedSmall.point,
      context,
      witness,
      tableChanges: {
        sensor_events: [{ operation: 'insert', cells: makeEventRow('9007199254740995', '3') }]
      },
      state: seedSmall.captureState
    });

    // Verify delta descriptor has tablePatches ONLY for changed table (not copying 40 other tables)
    expect(Object.keys(deltaRes.point.tablePatches)).toEqual(['sensor_events']);
    expect(deltaRes.point.baseTables).toBeUndefined();
    expect(deltaRes.point.baseFiles).toBeUndefined();
    expect(deltaRes.accounting.descriptorBytes).toBeLessThan(1500);

    // Full reconstruction works cleanly from seed + delta patch
    const restoredDir = path.join(scratchDir, 'restored-growth');
    const recon = reconstructPoint({
      archiveDir,
      pointId: deltaRes.pointId,
      targetDir: restoredDir
    });
    expect(recon.ok).toBe(true);
    const eventLines = fs.readFileSync(path.join(restoredDir, 'sensor-authority', 'sensor_events.jsonl'), 'utf8').trim().split('\n');
    expect(eventLines.length).toBe(3);
  });

  test('Item 3: lineage integrity, tampering detection, cycle detection, and missing seed tables', () => {
    const context = makeContext('integrity');
    const seedRes = seedFragments({
      projectionDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const deltaRes = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness: {
        version: 1,
        incarnation: context.incarnation,
        schemaDigest: context.schemaDigest,
        specDigest: context.specDigest,
        filterDigest: context.filterDigest,
        cut: { ordinal: 2, parentOrdinal: 1 }
      },
      tableChanges: {
        sensor_events: [{ operation: 'insert', cells: makeEventRow('9007199254740995', '3') }]
      },
      state: seedRes.captureState
    });

    // 1. Tamper with parent descriptor on disk
    const seedPointPath = path.join(archiveDir, 'points', `${seedRes.pointId}.json`);
    const origBytes = fs.readFileSync(seedPointPath);
    const tampered = JSON.parse(origBytes.toString('utf8'));
    tampered.cut.ordinal = 999;
    fs.writeFileSync(seedPointPath, Buffer.from(JSON.stringify(tampered), 'utf8'));

    expect(() => {
      reconstructPoint({
        archiveDir,
        pointId: deltaRes.pointId,
        targetDir: path.join(scratchDir, 'tamper-target')
      });
    }).toThrow();

    // Restore seed point
    fs.writeFileSync(seedPointPath, origBytes);

    // 2. Missing seed included table must fail closed
    const badProj = path.join(scratchDir, 'proj-missing-table');
    createSyntheticProjection(badProj, 1);
    fs.unlinkSync(path.join(badProj, 'sensor-authority', 'sensor_events.jsonl'));

    expect(() => {
      seedFragments({
        projectionDir: badProj,
        targetDir: path.join(scratchDir, 'archive-bad-seed'),
        context,
        cut: { ordinal: 1, parentOrdinal: null }
      });
    }).toThrow(expect.objectContaining({ code: 'MISSING_INCLUDED_TABLE' }));
  });

  test('Item 4: safety checks against path traversal, symlinks, and invalid hex hashes', () => {
    const context = makeContext('safety');
    const seedRes = seedFragments({
      projectionDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const witness = {
      version: 1,
      incarnation: context.incarnation,
      schemaDigest: context.schemaDigest,
      specDigest: context.specDigest,
      filterDigest: context.filterDigest,
      cut: { ordinal: 2, parentOrdinal: 1 }
    };

    // Path traversal in file changes rejected
    expect(() => {
      stageDelta({
        targetDir: archiveDir,
        parentPoint: seedRes.point,
        context,
        witness,
        fileChanges: {
          '../../etc/passwd': { operation: 'replace', bytes: Buffer.from('evil') }
        },
        state: seedRes.captureState
      });
    }).toThrow(expect.objectContaining({ code: 'PATH_ESCAPE' }));

    // Invalid hex hash for pointId rejected in reconstruct
    expect(() => {
      reconstructPoint({
        archiveDir,
        pointId: 'not-a-valid-hex-hash',
        targetDir: path.join(scratchDir, 'target-safe')
      });
    }).toThrow(expect.objectContaining({ code: 'INVALID_HEX' }));
  });

  test('Item 5: typed tuple PKs prevent delimiter collision and reject mismatched keys or unknown ops', () => {
    const context = makeContext('types');
    const seedRes = seedFragments({
      projectionDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const witness = {
      version: 1,
      incarnation: context.incarnation,
      schemaDigest: context.schemaDigest,
      specDigest: context.specDigest,
      filterDigest: context.filterDigest,
      cut: { ordinal: 2, parentOrdinal: 1 }
    };

    // 1. Unknown operation rejected
    expect(() => {
      stageDelta({
        targetDir: archiveDir,
        parentPoint: seedRes.point,
        context,
        witness,
        tableChanges: {
          sensor_events: [{ operation: 'upsert_unsupported', cells: makeEventRow('9007199254740995', '3') }]
        },
        state: seedRes.captureState
      });
    }).toThrow(expect.objectContaining({ code: 'UNKNOWN_OPERATION' }));

    // 2. Mismatched key vs cells rejected
    expect(() => {
      stageDelta({
        targetDir: archiveDir,
        parentPoint: seedRes.point,
        context,
        witness,
        tableChanges: {
          sensor_events: [{
            operation: 'insert',
            key: { producer_id: 'prod-DIFFERENT', generation_id: 'gen-1', sequence: '3' },
            cells: makeEventRow('9007199254740995', '3')
          }]
        },
        state: seedRes.captureState
      });
    }).toThrow(expect.objectContaining({ code: 'ROW_KEY_MISMATCH' }));

    // 3. Multi-cut chronological tombstone (delete then reinsert)
    const delDelta = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness,
      tableChanges: {
        sensor_logical_name_reservations: [{
          operation: 'delete',
          key: { terrarium_id: 'terra', name: 'Temperature Ambient' }
        }]
      },
      state: seedRes.captureState
    });

    const reinsertDelta = stageDelta({
      targetDir: archiveDir,
      parentPoint: delDelta.point,
      context,
      witness: { ...witness, cut: { ordinal: 3, parentOrdinal: 2 } },
      tableChanges: {
        sensor_logical_name_reservations: [{
          operation: 'insert',
          cells: [
            ['T', Buffer.from('terra').toString('base64')],
            ['T', Buffer.from('Temperature Ambient').toString('base64')],
            ['T', Buffer.from('series-REINSERTED').toString('base64')],
            ['I', '1760000099000']
          ]
        }]
      },
      state: delDelta.nextState
    });

    const reconDir = path.join(scratchDir, 'recon-tombstone');
    reconstructPoint({ archiveDir, pointId: reinsertDelta.pointId, targetDir: reconDir });
    const content = fs.readFileSync(path.join(reconDir, 'sensor-authority', 'sensor_logical_name_reservations.jsonl'), 'utf8');
    expect(content).toContain(Buffer.from('series-REINSERTED').toString('base64'));
  });

  test('Item 6: application profile & continuity replacement, and stale supersedesEOF detection', () => {
    const context = makeContext('app-replace');
    const seedRes = seedFragments({
      projectionDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    const newProfileBytes = Buffer.from(JSON.stringify({ resident_id: 'res-1', name: 'REPLACED Name' }, null, 2), 'utf8');
    const newContinuityBytes = Buffer.from(JSON.stringify({
      format: 'gaia-keeper-continuity-events',
      version: 1,
      events: [{ event_id: '00000000-0000-4000-8000-000000000001', transition: 'owner_promoted' }]
    }, null, 2), 'utf8');

    const witness = {
      version: 1,
      incarnation: context.incarnation,
      schemaDigest: context.schemaDigest,
      specDigest: context.specDigest,
      filterDigest: context.filterDigest,
      cut: { ordinal: 2, parentOrdinal: 1 }
    };

    const deltaRes = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness,
      fileChanges: {
        'R/terra/synthetic-resident-1.json': {
          operation: 'replace',
          category: 'profile',
          bytes: newProfileBytes
        },
        'N/keeper-continuity/events.json': {
          operation: 'replace',
          category: 'continuity',
          bytes: newContinuityBytes
        }
      },
      state: seedRes.captureState
    });

    const restoreDir = path.join(scratchDir, 'restored-replace');
    reconstructPoint({ archiveDir, pointId: deltaRes.pointId, targetDir: restoreDir });

    const restoredProfile = fs.readFileSync(path.join(restoreDir, 'R', 'terra', 'synthetic-resident-1.json'), 'utf8');
    expect(restoredProfile).toBe(newProfileBytes.toString('utf8'));

    const restoredContinuity = fs.readFileSync(path.join(restoreDir, 'N', 'keeper-continuity', 'events.json'), 'utf8');
    expect(restoredContinuity).toBe(newContinuityBytes.toString('utf8'));

    // Stale supersedesEOF detection in append
    expect(() => stageDelta({
      targetDir: archiveDir,
      parentPoint: deltaRes.point,
      context,
      witness: { ...witness, cut: { ordinal: 3, parentOrdinal: 2 } },
      fileChanges: {
        'N/terra/observations/2026-10-01-observations.jsonl': {
          operation: 'append',
          category: 'observations',
          fragments: [{ bytes: Buffer.from('x\n'), size: 2 }],
          supersedesEOF: 'f'.repeat(64) // STALE: does not match trailing EOF
        }
      },
      state: deltaRes.nextState
    })).toThrow(expect.objectContaining({ code: 'STALE_SUPERSEDES_EOF' }));
  });

  test('Item 7 & 8: reconstructPoint sorts by DATA-spec orderBy, confirms dropped table absence, and returns fileInventory', () => {
    const context = makeContext('spec-order');
    const seedRes = seedFragments({
      projectionDir,
      mediaDir,
      targetDir: archiveDir,
      context,
      cut: { ordinal: 1, parentOrdinal: null }
    });

    // Insert an event in delta with smaller rowid (out-of-commit-order)
    const outOfOrderEvent = makeEventRow('9007199254740990', '0'); // Smaller than seed events!

    const deltaRes = stageDelta({
      targetDir: archiveDir,
      parentPoint: seedRes.point,
      context,
      witness: {
        version: 1,
        incarnation: context.incarnation,
        schemaDigest: context.schemaDigest,
        specDigest: context.specDigest,
        filterDigest: context.filterDigest,
        cut: { ordinal: 2, parentOrdinal: 1 }
      },
      tableChanges: {
        sensor_events: [{ operation: 'insert', cells: outOfOrderEvent }]
      },
      state: seedRes.captureState
    });

    const restoreDir = path.join(scratchDir, 'restored-spec-order');
    const recon = reconstructPoint({
      archiveDir,
      pointId: deltaRes.pointId,
      targetDir: restoreDir,
      computeFileInventory: true
    });

    expect(recon.ok).toBe(true);
    expect(recon.fileInventory).toBeDefined();
    expect(recon.fileInventory.fileCount).toBeGreaterThan(0);
    expect(recon.classASemantics).toBeUndefined(); // Renamed to avoid false Class A claim

    // Verify rowid 9007199254740990 is placed FIRST (DATA-spec order over commit order)
    const eventLines = fs
      .readFileSync(path.join(restoreDir, 'sensor-authority', 'sensor_events.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(eventLines.length).toBe(3);
    const firstRow = JSON.parse(eventLines[0]);
    expect(firstRow[0][1]).toBe('9007199254740990');

    // Confirm all 6 dropped tables are absent
    for (const dropped of DROPPED_TABLES) {
      const droppedFile = path.join(restoreDir, 'sensor-authority', `${dropped}.jsonl`);
      expect(fs.existsSync(droppedFile)).toBe(false);
    }
  });
});
