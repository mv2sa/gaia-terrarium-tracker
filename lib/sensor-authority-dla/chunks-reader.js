'use strict';

const crypto = require('crypto');
const { decodeRow } = require('./codec');
const { createTableHasher, hashRow } = require('./evidence');
const { isDla } = require('./schema');
const { DESCRIPTORS, HEX, requireArchive, archiveError, exact, integer, chunkPath, normalizeLimits } = require('./archive-contract');

function compareOrder(left, right) {
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] === right[i]) continue;
    if (typeof left[i] === 'bigint') return left[i] < right[i] ? -1 : 1;
    return Buffer.compare(Buffer.from(left[i]), Buffer.from(right[i]));
  }
  return 0;
}

function lineConsumer(maxBytes, accept) {
  let buffer = Buffer.allocUnsafe(Math.min(65536, maxBytes));
  let length = 0;
  return {
    push(block) {
      requireArchive(Buffer.isBuffer(block) && block.length > 0, 'chunk_bytes');
      let offset = 0;
      while (offset < block.length) {
        const end = block.indexOf(10, offset);
        const stop = end < 0 ? block.length : end;
        const needed = length + stop - offset;
        requireArchive(needed + 1 <= maxBytes, 'row_quota');
        if (needed > buffer.length) {
          const bigger = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(needed, buffer.length * 2)));
          buffer.copy(bigger, 0, 0, length);
          buffer = bigger;
        }
        block.copy(buffer, length, offset, stop);
        length = needed;
        if (end >= 0) {
          requireArchive(length > 0, 'blank_row');
          accept(buffer.subarray(0, length));
          length = 0;
        }
        offset = stop + 1;
      }
    },
    finish() { requireArchive(length === 0, 'truncated_row'); }
  };
}

function tableReader(database, table, limits) {
  requireArchive(isDla(database), 'target');
  exact(table, ['source', 'dla_table', 'root', 'rows', 'chunks']);
  requireArchive(Object.hasOwn(DESCRIPTORS, table.source) && integer(table.rows) && HEX.test(table.root), 'table');
  const descriptor = DESCRIPTORS[table.source];
  requireArchive(table.dla_table === descriptor.dlaTable, 'table');
  const insert = database.prepare(descriptor.dlaInsertSql);
  const hasher = createTableHasher(table.source, table.rows);
  const order = descriptor.orderBy.split(',').map(part => part.trim().split(' ')[0]
    .replace(/^rowid$/, descriptor.sourceRowidColumn));
  let previous = null;
  let ordinal = 0;
  let rows = 0;
  let finished = false;

  function accept(bytes) {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const cells = JSON.parse(text);
    requireArchive(JSON.stringify(cells) === text, 'canonical_row');
    const row = decodeRow(cells, descriptor.projectedColumns);
    requireArchive(descriptor.pkColumns.every(key => row[key] !== null && row[key] !== ''), 'identity');
    const key = order.map(name => row[name]);
    requireArchive(previous === null || compareOrder(previous, key) < 0, 'order');
    // DLA's disk-backed UNIQUE indexes enforce non-adjacent physical identities
    // for rowid-ordered tables, not an unbounded in-memory Set.
    insert.run(...descriptor.dlaColumns.map(name => row[name]));
    hasher.update(hashRow(cells, descriptor.projectedColumns));
    previous = key;
    rows += 1;
  }

  return {
    readChunk(chunk, blocks) {
      requireArchive(!finished, 'reader_finished');
      ordinal += 1;
      exact(chunk, ['path', 'size', 'sha256']);
      requireArchive(chunk.path === chunkPath(table.source, ordinal) && integer(chunk.size, 1)
        && chunk.size <= limits.maxEntryBytes && HEX.test(chunk.sha256), 'chunk');
      requireArchive(JSON.stringify(chunk) === JSON.stringify(table.chunks[ordinal - 1]), 'chunk_descriptor');
      let size = 0;
      const hash = crypto.createHash('sha256');
      const consumer = lineConsumer(limits.maxEntryBytes, accept);
      for (const block of blocks) {
        size += block.length;
        requireArchive(size <= chunk.size, 'chunk_size');
        hash.update(block);
        consumer.push(block);
      }
      consumer.finish();
      requireArchive(size === chunk.size && hash.digest('hex') === chunk.sha256, 'chunk_digest');
    },
    finish() {
      requireArchive(!finished && ordinal === table.chunks.length, 'chunk_count');
      finished = true;
      const root = hasher.digest();
      requireArchive(root === table.root, 'table_root');
      return { root, rows };
    }
  };
}

// Caller must use one deferred-FK transaction for all tables and roll it back on
// any failure. This helper only accepts a DLA target, never a live V10 handle.
function createDlaTableReader({ database, table, limits: input }) {
  try {
    const reader = tableReader(database, table, normalizeLimits(input));
    return {
      readChunk(chunk, blocks) {
        try { reader.readChunk(chunk, blocks); } catch (_) { throw archiveError('chunk'); }
      },
      finish() {
        try { return reader.finish(); } catch (_) { throw archiveError('table'); }
      }
    };
  } catch (_) {
    throw archiveError('table');
  }
}

module.exports = { createDlaTableReader };
