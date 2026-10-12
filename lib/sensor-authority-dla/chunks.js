'use strict';

const { encodeRow } = require('./codec');
const { hashRow, createTableHasher } = require('./evidence');
const { DESCRIPTORS, requireArchive, archiveError, chunkPath, normalizeLimits } = require('./archive-contract');
const { createDlaTableReader } = require('./chunks-reader');

function encodeDlaRow(table, row) {
  try {
    requireArchive(Object.hasOwn(DESCRIPTORS, table), 'table');
    return Buffer.from(JSON.stringify(encodeRow(row, DESCRIPTORS[table].projectedColumns)) + '\n');
  } catch (_) {
    throw archiveError('row');
  }
}

// A sink is owned by export staging. It streams writes and returns only the
// archive descriptor on finish; no table history or row-hash array is retained.
function writeDlaChunks({ table, rows, count, stage, limits: input }) {
  const limits = normalizeLimits(input);
  const descriptor = DESCRIPTORS[table];
  requireArchive(Object.hasOwn(DESCRIPTORS, table), 'table');
  const hasher = createTableHasher(table, count);
  const chunks = [];
  let sink = null;
  let size = 0;
  for (const row of rows) {
    const bytes = encodeDlaRow(table, row);
    requireArchive(bytes.length <= limits.maxEntryBytes, 'row_quota');
    if (sink && size + bytes.length > limits.maxEntryBytes) {
      chunks.push(sink.finish());
      sink = null;
    }
    if (!sink) {
      sink = stage.openFile(chunkPath(table, chunks.length + 1));
      size = 0;
    }
    sink.write(bytes);
    size += bytes.length;
    hasher.update(hashRow(row, descriptor.projectedColumns));
  }
  if (sink) chunks.push(sink.finish());
  return { source: table, dla_table: descriptor.dlaTable, root: hasher.digest(), rows: count, chunks };
}

module.exports = { encodeDlaRow, writeDlaChunks, createDlaTableReader };
