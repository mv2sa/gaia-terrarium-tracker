'use strict';

// Generated, empty-table prepared authority data only: never opens SQLite or
// enrolls/activates authority. Exercises the existing validated staged port.
const fs = require('fs');
const path = require('path');
const { TABLES, DESCRIPTORS, COMPANION_PATH, CLASSES } = require('../../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashOverallRoot, sha256 } = require('../../lib/sensor-authority-dla/evidence');

function createPreparedAuthorityFixture(terrariums) {
  const expected = new Map();
  return { expected, async stage({ scratchDir }) {
    const tables = TABLES.map(source => ({ source, dla_table: DESCRIPTORS[source].dlaTable,
      root: hashTable(source, []), rows: 0, chunks: [] }));
    const companionBytes = Buffer.from('{"companion":true}');
    const sensorAuthority = { format: 'gaia-sensor-authority-logical', version: 1,
      context: { source_fingerprint: sha256('generated C06 fixture'), snapshot_time: '2026-01-01T00:00:00.000Z',
        export_operation_id: '00000000-0000-4000-8000-000000000091', app_version: '1.0.0', terrariums,
        physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])), unresolved: 0 },
      tables, companion: { path: COMPANION_PATH, sha256: sha256(companionBytes) }, digest_classes: [...CLASSES],
      dla_root: hashOverallRoot(tables.map(table => ({ tableName: table.source, rowCount: table.rows, tableRoot: table.root }))) };
    const payloads = new Map([['sensor-authority/manifest.json', Buffer.from(JSON.stringify(sensorAuthority) + '\n')],
      [COMPANION_PATH, companionBytes]]);
    const archiveEntries = [];
    for (const [name, bytes] of payloads) {
      const filePath = path.join(scratchDir, name); fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
      const descriptor = { name, filePath, size: bytes.length, sha256: sha256(bytes) };
      archiveEntries.push(descriptor); expected.set(name, { size: descriptor.size, sha256: descriptor.sha256 });
    }
    return { sensorAuthority, archiveEntries, stagedFiles: archiveEntries.map(entry => ({ ...entry, path: entry.name })),
      totalBytes: [...expected.values()].reduce((sum, item) => sum + item.size, 0), entryCount: archiveEntries.length };
  } };
}

module.exports = { createPreparedAuthorityFixture };
