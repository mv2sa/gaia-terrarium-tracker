'use strict';

const Database = require('better-sqlite3');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { DESCRIPTORS, chunkPath } = require('../lib/sensor-authority-dla/archive-contract');
const { encodeDlaRow, writeDlaChunks, createDlaTableReader } = require('../lib/sensor-authority-dla/chunks');
const { createTableHasher, hashRow, sha256 } = require('../lib/sensor-authority-dla/evidence');

function configRow(revisionId, payload) {
  return { revision_id: revisionId, terrarium_id: 'terra', label: 'temp',
    payload_json: payload, payload_hash: 'a'.repeat(64), created_at_ms: 1 };
}

function gapRow(sequence, rangeEnd) {
  return { producer_id: 'producer', generation_id: 'generation', sequence,
    range_end: rangeEnd, reason: 'outbox_quota' };
}

function build(source, rows) {
  const descriptor = DESCRIPTORS[source];
  const hasher = createTableHasher(source, rows.length);
  const lines = rows.map(row => {
    hasher.update(hashRow(row, descriptor.projectedColumns));
    return encodeDlaRow(source, row);
  });
  const bytes = Buffer.concat(lines);
  const chunk = { path: chunkPath(source, 1), size: bytes.length, sha256: sha256(bytes) };
  const table = { source, dla_table: descriptor.dlaTable, root: hasher.digest(), rows: rows.length, chunks: [chunk] };
  return { descriptor, bytes, chunk, table };
}

function dlaDb() {
  const db = new Database(':memory:');
  createDlaSchema(db);
  db.pragma('foreign_keys = OFF');
  return db;
}

function withDb(callback) {
  const database = dlaDb();
  try { return callback(database); } finally { database.close(); }
}

function read(database, table, chunk, bytes, limits = {}) {
  const reader = createDlaTableReader({ database, table, limits });
  reader.readChunk(chunk, [bytes]);
  return reader.finish();
}

describe('DLA chunk encoding and streaming', () => {
  test('encodes canonical rows and fails closed on unknown or malformed input', () => {
    const line = encodeDlaRow('sensor_gap_markers', gapRow(1, 2));
    expect(line[line.length - 1]).toBe(10);
    expect(JSON.parse(line.toString())).toBeInstanceOf(Array);
    expect(() => encodeDlaRow('sensor_not_a_table', {}))
      .toThrow(expect.objectContaining({ check: 'row' }));
    expect(() => encodeDlaRow('sensor_gap_markers', { producer_id: 'producer' }))
      .toThrow(expect.objectContaining({ check: 'row' }));
  });

  test('streams deterministic chunks and splits at the per-entry budget', () => {
    const rows = [configRow('a'.repeat(64), 'one'), configRow('b'.repeat(64), 'two')];
    const sizes = rows.map(row => encodeDlaRow('sensor_config_revisions', row).length);
    const maxEntryBytes = Math.max(...sizes);
    const files = new Map();
    const stage = {
      openFile(path) {
        const parts = [];
        files.set(path, parts);
        return {
          write(bytes) { parts.push(Buffer.from(bytes)); },
          finish() { const buffer = Buffer.concat(parts);
            return { path, size: buffer.length, sha256: sha256(buffer) }; }
        };
      }
    };
    const projected = writeDlaChunks({ table: 'sensor_config_revisions', rows,
      count: rows.length, stage, limits: { maxEntryBytes } });
    expect(projected.rows).toBe(2);
    expect(projected.root).toMatch(/^[0-9a-f]{64}$/);
    expect(files.size).toBe(2);
    expect(projected.chunks.map(chunk => chunk.path))
      .toEqual([chunkPath('sensor_config_revisions', 1), chunkPath('sensor_config_revisions', 2)]);
    expect(() => writeDlaChunks({ table: 'sensor_not_a_table', rows: [], count: 0, stage, limits: { maxEntryBytes } }))
      .toThrow(expect.objectContaining({ check: 'table' }));
  });
});

describe('DLA chunk reader validation', () => {
  test('reads a deterministic chunk and grows the line buffer for oversized rows', () => {
    const rows = [configRow('a'.repeat(64), 'x'.repeat(50000)), configRow('b'.repeat(64), 'small')];
    const { table, chunk, bytes } = build('sensor_config_revisions', rows);
    expect(bytes.length).toBeGreaterThan(65536);
    const db = dlaDb();
    try {
      const reader = createDlaTableReader({ database: db, table, limits: {} });
      expect(() => reader.finish()).toThrow(expect.objectContaining({ check: 'table' }));
      reader.readChunk(chunk, [bytes]);
      const result = reader.finish();
      expect(result.rows).toBe(2);
      expect(result.root).toBe(table.root);
      expect(() => reader.readChunk(chunk, [bytes])).toThrow(expect.objectContaining({ check: 'chunk' }));
      expect(db.prepare('SELECT COUNT(*) AS count FROM sensor_config_revisions').get().count).toBe(2);
    } finally { db.close(); }
  });

  test('rejects duplicate ordering keys and descending integer keys', () => {
    const duplicate = build('sensor_config_revisions',
      [configRow('a'.repeat(64), 'one'), configRow('a'.repeat(64), 'two')]);
    const db = dlaDb();
    try {
      expect(() => read(db, duplicate.table, duplicate.chunk, duplicate.bytes))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', check: 'chunk' }));
    } finally { db.close(); }

    const descending = build('sensor_gap_markers', [gapRow(5, 9), gapRow(3, 4)]);
    const second = dlaDb();
    try {
      expect(() => read(second, descending.table, descending.chunk, descending.bytes))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    } finally { second.close(); }
  });

  test('rejects truncated and blank rows', () => {
    const built = build('sensor_config_revisions', [configRow('a'.repeat(64), 'one')]);
    const truncated = built.bytes.subarray(0, built.bytes.length - 1);
    const chunk = { path: built.chunk.path, size: truncated.length, sha256: sha256(truncated) };
    const db = dlaDb();
    try {
      expect(() => read(db, { ...built.table, chunks: [chunk] }, chunk, truncated))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    } finally { db.close(); }

    const blank = Buffer.from('\n\n');
    const blankChunk = { path: built.chunk.path, size: blank.length, sha256: sha256(blank) };
    const blankTable = { ...built.table, root: 'b'.repeat(64), chunks: [blankChunk] };
    const second = dlaDb();
    try {
      expect(() => read(second, blankTable, blankChunk, blank))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    } finally { second.close(); }
  });

  test('rejects descriptor, path, size, digest, count and root drift', () => {
    const built = build('sensor_config_revisions', [configRow('a'.repeat(64), 'one')]);
    withDb(db => {
      const wrongPath = { ...built.chunk, path: chunkPath('sensor_config_revisions', 2) };
      expect(() => read(db, { ...built.table, chunks: [wrongPath] }, wrongPath, built.bytes))
        .toThrow(expect.objectContaining({ check: 'chunk' }));

      const mismatchedTable = { ...built.table, chunks: [{ ...built.chunk, size: built.chunk.size + 1 }] };
      expect(() => read(db, mismatchedTable, built.chunk, built.bytes))
        .toThrow(expect.objectContaining({ check: 'chunk' }));

      const shortSize = { ...built.chunk, size: 1 };
      expect(() => read(db, { ...built.table, chunks: [shortSize] }, shortSize, built.bytes))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    });

    withDb(db => {
      // The digest is checked after the row is accepted, so this case needs an
      // isolated target to prove the post-insert digest failure.
      const badDigest = { ...built.chunk, sha256: sha256('nope') };
      expect(() => read(db, { ...built.table, chunks: [badDigest] }, badDigest, built.bytes))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    });

    withDb(db => {
      const reader = createDlaTableReader({ database: db, table: { ...built.table, root: 'c'.repeat(64) }, limits: {} });
      reader.readChunk(built.chunk, [built.bytes]);
      expect(() => reader.finish()).toThrow(expect.objectContaining({ check: 'table' }));
    });

    withDb(db => {
      const empty = createDlaTableReader({ database: db, table: built.table, limits: {} });
      expect(() => empty.readChunk(built.chunk, [Buffer.alloc(0)]))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
      expect(() => empty.readChunk(built.chunk, ['not-a-buffer']))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    });

    const two = build('sensor_config_revisions',
      [configRow('a'.repeat(64), 'one'), configRow('b'.repeat(64), 'two')]);
    const chunks = [two.chunk, { path: chunkPath('sensor_config_revisions', 2), size: 5, sha256: sha256('x') }];
    withDb(counting => {
      const reader = createDlaTableReader({ database: counting, table: { ...two.table, chunks }, limits: {} });
      reader.readChunk(chunks[0], [two.bytes]);
      expect(() => reader.finish()).toThrow(expect.objectContaining({ check: 'table' }));
    });
  });

  test('quarantines helper misuse behind a non-DLA target or oversized row', () => {
    const built = build('sensor_config_revisions', [configRow('a'.repeat(64), 'one')]);
    const plain = new Database(':memory:');
    try {
      expect(() => createDlaTableReader({ database: plain, table: built.table, limits: {} }))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', check: 'table' }));
    } finally { plain.close(); }

    const db = dlaDb();
    try {
      expect(() => createDlaTableReader({ database: db, table: { source: 'sensor_config_revisions' }, limits: {} }))
        .toThrow(expect.objectContaining({ check: 'table' }));
      const reader = createDlaTableReader({ database: db, table: built.table, limits: { maxEntryBytes: 1 } });
      expect(() => reader.readChunk(built.chunk, [built.bytes]))
        .toThrow(expect.objectContaining({ check: 'chunk' }));
    } finally { db.close(); }
  });
});
