'use strict';

const { fault, serializeItem, TYPES } = require('./timeline-index-contract');

const SCHEMA = `CREATE TABLE items (
  undated INTEGER NOT NULL, day INTEGER NOT NULL, unknown INTEGER NOT NULL,
  time REAL NOT NULL, rank INTEGER NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (undated, day, unknown, time, rank, id), UNIQUE (rank, id)
) WITHOUT ROWID`;
const INSERT = 'INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?)';

function createTimelineBuilder({ storage, entries, sourceReaders, limits, now }) {
  function capacity(entry) {
    let otherBytes = 0;
    for (const other of entries.values()) if (other !== entry) otherBytes += other.bytes;
    // Three times allocated pages plus 64KiB covers database, rollback journal/page
    // headers and conservative filesystem headroom. No WAL or disk-backed temp sort.
    const pages = Math.floor((limits.maxBytes - otherBytes - 65536) / (3 * 4096));
    if (pages < Math.max(4, entry.db.pragma('page_count', { simple: true }))) throw fault('TIMELINE_CAPACITY');
    entry.db.pragma(`max_page_count = ${pages}`); // manager-owned bounded integer, never user SQL
  }
  function measure(entry) {
    entry.bytes = 65536 + 3 * 4096 * entry.db.pragma('page_count', { simple: true });
  }
  function active(entry) {
    if (entry.cancelled) throw fault('TIMELINE_CANCELLED');
  }
  function write(entry, insert, row) {
    try {
      storage.verify(entry);
      capacity(entry);
      insert.run(...row);
      measure(entry);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw fault('TIMELINE_INVALID_ITEM');
      if (error.code === 'SQLITE_FULL' || error.code === 'TIMELINE_CAPACITY') throw fault('TIMELINE_CAPACITY');
      throw fault('TIMELINE_CACHE_UNAVAILABLE');
    }
  }
  async function source(entry, type, insert) {
    entry.db.exec('SAVEPOINT source');
    try {
      const iterable = sourceReaders[type](entry.scope, {
        query: entry.query, signal: entry.controller.signal, maxItemBytes: limits.maxItemBytes,
      });
      for await (const item of iterable) {
        active(entry);
        if (++entry.scanned > limits.maxRecords) throw fault('TIMELINE_CAPACITY');
        const row = serializeItem(item, type, entry.query, limits.maxItemBytes);
        if (row) write(entry, insert, row);
        // Async generators can yield synchronously forever; let requests/cancellation run.
        if (entry.scanned % 128 === 0) await new Promise(resolve => setImmediate(resolve));
      }
      active(entry);
      entry.db.exec('RELEASE source');
      entry.sources[type] = { state: 'complete' };
    } catch (error) {
      active(entry);
      // Reader failures may be rejected strings/null, not necessarily Error instances.
      error = error || {};
      if (error.code === 'SQLITE_FULL' || error.code === 'TIMELINE_CAPACITY') throw fault('TIMELINE_CAPACITY');
      // SQL/cache faults are not evidence that a source itself is unavailable.
      if (typeof error.code === 'string' && error.code.startsWith('SQLITE_')) throw error;
      if (error.timelineFault && error.code !== 'TIMELINE_INVALID_ITEM') throw error;
      entry.db.exec('ROLLBACK TO source; RELEASE source');
      measure(entry);
      entry.sources[type] = { state: 'unavailable', code: 'TIMELINE_SOURCE_UNAVAILABLE' };
    }
  }
  async function build(entry) {
    active(entry);
    storage.allocate(entry);
    capacity(entry);
    entry.db.exec(SCHEMA);
    measure(entry);
    const insert = entry.db.prepare(INSERT);
    for (const type of TYPES) {
      if (entry.query.types.includes(type)) await source(entry, type, insert);
    }
    active(entry);
    storage.verify(entry);
    entry.db.pragma('query_only = ON');
    entry.published = now();
    entry.state = 'ready';
  }
  return { build };
}

module.exports = { createTimelineBuilder };
