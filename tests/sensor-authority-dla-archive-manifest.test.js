'use strict';

const { validateDlaManifest, validateContext, manifestBytes } =
  require('../lib/sensor-authority-dla/archive-manifest');
const { TABLES, DESCRIPTORS, COMPANION_PATH, MANIFEST_PATH, CLASSES,
  ERROR_CATEGORIES, archiveError, classifyArchiveFailure, isReadOnlySnapshot } =
  require('../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashOverallRoot, sha256 } = require('../lib/sensor-authority-dla/evidence');

const context = {
  source_fingerprint: sha256('synthetic snapshot'),
  snapshot_time: '2030-01-01T00:00:00.000Z',
  export_operation_id: '00000000-0000-4000-8000-000000000090',
  app_version: '1.2.3',
  terrariums: ['terra'],
  physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])),
  unresolved: 0
};

function zeroTables() {
  return TABLES.map(source => ({ source, dla_table: DESCRIPTORS[source].dlaTable,
    root: hashTable(source, []), rows: 0, chunks: [] }));
}

function manifest(overrides = {}) {
  const tables = overrides.tables || zeroTables();
  const value = {
    format: 'gaia-sensor-authority-logical',
    version: 1,
    context: overrides.context || context,
    tables,
    companion: { path: COMPANION_PATH, sha256: sha256('companion-bytes') },
    digest_classes: [...CLASSES],
    dla_root: hashOverallRoot(tables.map(table => ({ tableName: table.source,
      rowCount: table.rows, tableRoot: table.root })))
  };
  for (const [key, override] of Object.entries(overrides)) {
    if (key !== 'tables' && key !== 'context') value[key] = override;
  }
  return value;
}

describe('DLA manifest structural validation', () => {
  test('accepts a complete zero-row projection using default limits', () => {
    expect(validateDlaManifest(manifest())).toBe(true);
  });

  test('requires sorted, unique registry terrarium identifiers with the neutral grammar', () => {
    const base = manifest();
    for (const terrariums of [['terra'], ['Tank_1', 'terra'], ['a'.repeat(65)], ['zoo']]) {
      expect(validateContext({ ...base.context, terrariums })).toBe(true);
    }
    for (const terrariums of [['zoo', 'terra'], ['terra', 'terra'], ['-tank'], [''], ['tank/1'], ['tank 1'], ['tänk'], [42]]) {
      expect(() => validateContext({ ...base.context, terrariums }))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID' }));
    }
  });

  test('failure categories are fixed, privacy-preserving and map raw causes', () => {
    expect(archiveError('row_quota')).toEqual(expect.objectContaining({ category: 'quota', check: 'row_quota' }));
    expect(archiveError('manifest_quota')).toEqual(expect.objectContaining({ category: 'quota' }));
    expect(archiveError('cleanup')).toEqual(expect.objectContaining({ category: 'cleanup' }));
    expect(archiveError('path')).toEqual(expect.objectContaining({ category: 'request' }));
    expect(archiveError('context')).toEqual(expect.objectContaining({ category: 'request' }));
    expect(archiveError('companion_snapshot')).toEqual(expect.objectContaining({ category: 'source_state' }));
    expect(archiveError('storage', ERROR_CATEGORIES.STORAGE, 'ENOSPC'))
      .toEqual(expect.objectContaining({ category: 'storage', errno: 'ENOSPC' }));

    const categorized = archiveError('table');
    expect(classifyArchiveFailure(categorized)).toBe(categorized);
    expect(classifyArchiveFailure(Object.assign(new Error('disk'), { code: 'EACCES' })))
      .toEqual(expect.objectContaining({ category: 'storage', errno: 'EACCES' }));
    expect(classifyArchiveFailure(Object.assign(new Error('spec'), { code: 'DLA_SPEC_INVALID' })))
      .toEqual(expect.objectContaining({ category: 'source_state' }));
    const internal = classifyArchiveFailure(new TypeError('boom /private/secret'));
    expect(internal).toEqual(expect.objectContaining({ category: 'internal', check: 'internal' }));
    expect(JSON.stringify(internal)).not.toContain('private');
    expect(internal.cause).toBeUndefined();
  });

  test('isReadOnlySnapshot accepts only readonly or query_only captured handles', () => {
    const base = { transaction() {}, inTransaction: false };
    expect(isReadOnlySnapshot(null)).toBe(false);
    expect(isReadOnlySnapshot({ ...base })).toBe(false);
    expect(isReadOnlySnapshot({ ...base, pragma: () => 0 })).toBe(false);
    expect(isReadOnlySnapshot({ transaction: 'nope', readonly: true })).toBe(false);
    expect(isReadOnlySnapshot({ ...base, inTransaction: true, readonly: true })).toBe(false);
    expect(isReadOnlySnapshot({ ...base, readonly: true })).toBe(true);
    expect(isReadOnlySnapshot({ ...base, pragma: () => 1 })).toBe(true);
  });

  test('rejects descriptor, digest-class, companion, table and root drift', () => {
    const value = manifest();
    const mutations = [
      { version: 2 },
      { format: 'gaia-sensor-authority-logical-v2' },
      { digest_classes: ['recomputable_root'] },
      { companion: { path: 'sensor-authority/elsewhere.json', sha256: value.companion.sha256 } },
      { companion: { path: COMPANION_PATH, sha256: 'not-a-hash' } },
      { dla_root: 'a'.repeat(64) },
      { tables: value.tables.slice(1) }
    ];
    for (const mutation of mutations) {
      expect(() => validateDlaManifest({ ...value, ...mutation }))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID' }));
    }
    const strayChunk = value.tables.map((table, index) => index === 0
      ? { ...table, chunks: [{ path: 'sensor-authority/sensor_events/0001.ndjson', size: 1, sha256: sha256('x') }] }
      : table);
    expect(() => validateDlaManifest({ ...value, tables: strayChunk })).toThrow();
    const wrongSource = value.tables.map((table, index) => index === 0
      ? { ...table, source: TABLES[1] } : table);
    expect(() => validateDlaManifest({ ...value, tables: wrongSource })).toThrow();
  });

  test('rejects non-canonical context identities and count drift', () => {
    const base = manifest();
    const badContexts = [
      { ...base.context, source_fingerprint: 'zz' },
      { ...base.context, snapshot_time: '2030-01-01T00:00:00Z' },
      { ...base.context, export_operation_id: 'not-a-uuid' },
      { ...base.context, app_version: 'v1' },
      { ...base.context, unresolved: 1 },
      { ...base.context, physical_counts: { ...base.context.physical_counts, sensor_events: -1 } },
      { ...base.context, extra: true }
    ];
    for (const contextValue of badContexts) {
      expect(() => validateContext(contextValue)).toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID' }));
    }
    const mismatched = { ...base.context, physical_counts: { ...base.context.physical_counts, sensor_events: 3 } };
    expect(() => validateDlaManifest(manifest({ context: mismatched }))).toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID' }));
  });

  test('validates the optional inner inventory including companion bytes', () => {
    const value = manifest();
    const bytes = manifestBytes(value);
    const entries = [
      { path: MANIFEST_PATH, size: bytes.length, sha256: sha256(bytes) },
      { path: COMPANION_PATH, size: 7, sha256: value.companion.sha256 }
    ];
    expect(validateDlaManifest(value, { entries })).toBe(true);
    expect(() => validateDlaManifest(value, { entries: entries.slice(1) })).toThrow();
    expect(() => validateDlaManifest(value, { entries: [{ ...entries[0] }, { ...entries[1], sha256: sha256('other') }] })).toThrow();
    expect(() => validateDlaManifest(value, { entries: [{ ...entries[0], size: bytes.length + 1 }, { ...entries[1] }] })).toThrow();
    expect(() => validateDlaManifest(value, { entries: [{ ...entries[0] }, { ...entries[0] }] })).toThrow();
  });
});
