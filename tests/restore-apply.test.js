'use strict';

// Focused unit coverage for lib/restore-apply.js -- the registry-merge/audit/legacy-path-
// correction/write-loop engine shared by the legacy synchronous `/api/backup/restore/apply`
// endpoint and the Project Blue Whale BW-02 job-based `/api/backup/restore/jobs/:id/apply`
// endpoint. Exercises every exported function directly against lightweight fakes (rather than
// real zip archives) so every branch -- including registry-merge conflicts, camera/role edge
// cases, and legacy-path-correction line-splitting -- is independently covered without needing
// the full HTTP router. Router-level integration (tests/routes-backup-restore-jobs.test.js,
// tests/routes-backup-demo.test.js) exercises this same engine end-to-end with real archives.

const {
  createRestoreApplyEngine,
  restoreLegacyPathRewritesFromRequest
} = require('../lib/restore-apply');
const { AuthProtectedPathError, assertNotAuthProtectedPath } = require('../lib/auth-data-protection');
const { contextEpoch } = require('../lib/occupancy-authority');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function makeEngine(overrides = {}) {
  const absent = () => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); };
  const fs = { mkdirSync: jest.fn(), readFileSync: jest.fn(absent), realpathSync: jest.fn(absent) };
  const path = { dirname: p => p.split('/').slice(0, -1).join('/') || '.', basename: p => p.split('/').slice(-1)[0] };
  return createRestoreApplyEngine({
    readZipEntryBuffer: jest.fn(),
    correctLegacyJsonPaths: jest.fn((text, rewrites) => ({ text, corrections: [] })),
    getRegistryTerrariums: registry => (Array.isArray(registry?.terrariums) ? registry.terrariums : []),
    isValidTrendDate: dateStr => /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')),
    getLocalDateStr: () => '2026-07-09',
    RestorePreviewError: class RestorePreviewError extends Error {
      constructor(message, code) {
        super(message);
        this.code = code;
      }
    },
    fileTargetPath: (notesDir, relPath) => `${notesDir}/${relPath}`,
    assertNoSymlinkPathComponents: jest.fn(),
    assertNotAuthProtectedPath: jest.fn(),
    writeFileAtomic: jest.fn(),
    path,
    ...overrides,
    fs: { ...fs, ...overrides.fs }
  });
}

describe('restoreLegacyPathRewritesFromRequest', () => {
  test('returns an array body field as-is', () => {
    expect(restoreLegacyPathRewritesFromRequest({ body: { legacyPathRewrites: [{ from: 'a', to: 'b' }] } }))
      .toEqual([{ from: 'a', to: 'b' }]);
  });

  test('parses a JSON-encoded string field (multipart form field case)', () => {
    expect(restoreLegacyPathRewritesFromRequest({ body: { legacyPathRewrites: '[{"from":"a","to":"b"}]' } }))
      .toEqual([{ from: 'a', to: 'b' }]);
  });

  test('returns an empty array for a blank string, missing field, or missing body', () => {
    expect(restoreLegacyPathRewritesFromRequest({ body: { legacyPathRewrites: '   ' } })).toEqual([]);
    expect(restoreLegacyPathRewritesFromRequest({ body: {} })).toEqual([]);
    expect(restoreLegacyPathRewritesFromRequest({})).toEqual([]);
  });
});

describe('mergeRegistryForRestore', () => {
  test('creates new terrariums and picks a default when none is set', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: null, terrariums: [] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'new-1', role: 'animal' }], 'additive', null);
    expect(merged.created).toEqual(['new-1']);
    expect(merged.updated).toEqual([]);
    expect(merged.registry.default_terrarium).toBe('new-1');
  });

  test('prefers the incoming default_terrarium when it exists among the merged terrariums', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: null, terrariums: [{ id: 'old-1', role: 'reference' }] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'new-1', role: 'animal' }], 'additive', 'new-1');
    expect(merged.registry.default_terrarium).toBe('new-1');
  });

  test('falls back to the first non-reference terrarium, then the first terrarium, when no default applies', () => {
    const engine = makeEngine();
    const referenceOnly = engine.mergeRegistryForRestore(
      { default_terrarium: null, terrariums: [] },
      [{ id: 'ref-1', role: 'reference' }],
      'additive',
      null
    );
    expect(referenceOnly.registry.default_terrarium).toBe('ref-1');
  });

  test('additive mode ignores incoming terrariums that already exist (no update)', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: 'old-1', terrariums: [{ id: 'old-1', role: 'animal', name: 'Old' }] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'old-1', role: 'animal', name: 'Renamed' }], 'additive', null);
    expect(merged.updated).toEqual([]);
    expect(merged.registry.terrariums[0].name).toBe('Old');
  });

  test('overwrite mode updates a matching terrarium with the same role', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: 'old-1', terrariums: [{ id: 'old-1', role: 'animal', name: 'Old' }] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'old-1', role: 'animal', name: 'New' }], 'overwrite', null);
    expect(merged.updated).toEqual(['old-1']);
    expect(merged.registry.terrariums[0].name).toBe('New');
  });

  test('overwrite mode throws a role-conflict RestorePreviewError when roles differ, defaulting a missing role to "animal"', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: null, terrariums: [{ id: 'old-1', name: 'Old' }] };
    expect(() => engine.mergeRegistryForRestore(existing, [{ id: 'old-1', role: 'reference' }], 'overwrite', null))
      .toThrow(/role conflict/i);
    try {
      engine.mergeRegistryForRestore(existing, [{ id: 'old-1', role: 'reference' }], 'overwrite', null);
    } catch (err) {
      expect(err.code).toBe('RESTORE_ROLE_CONFLICT');
      expect(err.status).toBe(409);
    }
  });

  test('skips an incoming terrarium with no id', () => {
    const engine = makeEngine();
    const merged = engine.mergeRegistryForRestore({ default_terrarium: null, terrariums: [] }, [{ role: 'animal' }], 'additive', null);
    expect(merged.created).toEqual([]);
    expect(merged.registry.terrariums).toEqual([]);
  });

  test('overwrite mode defaults a missing incoming role to "animal" when matching a same-defaulted existing role', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: null, terrariums: [{ id: 'old-1', name: 'Old' }] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'old-1', name: 'New' }], 'overwrite', null);
    expect(merged.updated).toEqual(['old-1']);
    expect(merged.registry.terrariums[0].name).toBe('New');
  });

  test('preserves an existing default_terrarium rather than overriding it', () => {
    const engine = makeEngine();
    const existing = { default_terrarium: 'old-1', terrariums: [{ id: 'old-1', role: 'animal' }] };
    const merged = engine.mergeRegistryForRestore(existing, [{ id: 'new-1', role: 'animal' }], 'additive', 'new-1');
    expect(merged.registry.default_terrarium).toBe('old-1');
  });
});

describe('restoreRegistryFromArchive', () => {
  test('returns manifest terrariums as-is when the archive has no notes/terrariums.json entry', async () => {
    const engine = makeEngine();
    const manifest = { terrariums: [{ id: 'a' }], files: [{ path: 'notes/a/config.json' }] };
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result).toEqual({ terrariums: manifest.terrariums });
  });

  test('reads the full archived registry, filtering to ids present in the manifest', async () => {
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from(JSON.stringify({
      default_terrarium: 'a',
      terrariums: [{ id: 'a', role: 'animal', extra: 'field' }, { id: 'not-in-manifest', role: 'animal' }]
    })));
    const engine = makeEngine({ readZipEntryBuffer });
    const manifest = {
      terrariums: [{ id: 'a' }],
      files: [{ path: 'notes/terrariums.json' }]
    };
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result.default_terrarium).toBe('a');
    expect(result.terrariums).toEqual([{ id: 'a', role: 'animal', extra: 'field' }]);
  });

  test('falls back to the manifest default_terrarium when the archived one is not in the filtered set', async () => {
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from(JSON.stringify({
      default_terrarium: 'not-in-manifest',
      terrariums: [{ id: 'a', role: 'animal' }]
    })));
    const engine = makeEngine({ readZipEntryBuffer });
    const manifest = { default_terrarium: 'manifest-default', terrariums: [{ id: 'a' }], files: [{ path: 'notes/terrariums.json' }] };
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result.default_terrarium).toBe('manifest-default');
  });

  test('falls back to manifest terrariums when the archived registry has none matching the manifest ids', async () => {
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from(JSON.stringify({
      terrariums: [{ id: 'not-in-manifest', role: 'animal' }]
    })));
    const engine = makeEngine({ readZipEntryBuffer });
    const manifest = { terrariums: [{ id: 'a' }], files: [{ path: 'notes/terrariums.json' }] };
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result).toEqual({ terrariums: manifest.terrariums });
  });

  test('falls back to manifest terrariums and logs when reading the archived registry fails', async () => {
    const readZipEntryBuffer = jest.fn().mockRejectedValue(new Error('zip read failed'));
    const engine = makeEngine({ readZipEntryBuffer });
    const manifest = { terrariums: [{ id: 'a' }], files: [{ path: 'notes/terrariums.json' }] };
    const logger = { error: jest.fn() };
    const result = await engine.restoreRegistryFromArchive('buf', manifest, { logger });
    expect(result).toEqual({ terrariums: manifest.terrariums });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('terrariums.json'), 'zip read failed');
  });

  test('uses the default console logger when none is injected', async () => {
    const readZipEntryBuffer = jest.fn().mockRejectedValue(new Error('zip read failed'));
    const engine = makeEngine({ readZipEntryBuffer });
    const manifest = { terrariums: [{ id: 'a' }], files: [{ path: 'notes/terrariums.json' }] };
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await engine.restoreRegistryFromArchive('buf', manifest);
      expect(result).toEqual({ terrariums: manifest.terrariums });
    } finally {
      spy.mockRestore();
    }
  });

  test('handles a manifest with no files array at all', async () => {
    const engine = makeEngine();
    const manifest = { terrariums: [{ id: 'a' }] };
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result).toEqual({ terrariums: manifest.terrariums });
  });

  test('handles a manifest with no terrariums array at all', async () => {
    const engine = makeEngine();
    const manifest = {};
    const result = await engine.restoreRegistryFromArchive('buf', manifest);
    expect(result).toEqual({ terrariums: [] });
  });
});

describe('restoredFileMatches', () => {
  test('allows only a complete raw observation prefix without modifying the appended log', async () => {
    const root = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-prefix-')));
    const notesDir = path.join(root, 'notes');
    const name = 'notes/tank/observations/2026-01-02-observations.jsonl';
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const prefix = Buffer.from([0xff, 0x0a, 0x0a, 0x7b, 0x0a]);
    const bytes = Buffer.concat([prefix, Buffer.from('new record\n')]);
    fs.writeFileSync(target, bytes);
    const engine = makeEngine({ fs, path, fileTargetPath: (_, relative) => path.join(root, relative) });
    const compare = (manifestPath, preparedBuffer, extra = {}) => engine.restoredFileMatches({
      notesDir, manifestPath, preparedBuffer, strictTarget: true, allowObservationAppend: true, ...extra
    });
    expect(await compare(name, prefix)).toBe(true);
    expect(await compare(name, bytes)).toBe(true);
    const unterminated = prefix.subarray(0, prefix.length - 1);
    expect(await compare(name, unterminated)).toBe(true);
    expect(await compare(name, Buffer.alloc(0))).toBe(false);
    expect(await compare(name, Buffer.from('different\n'))).toBe(false);
    expect(await compare(name, prefix, { allowObservationAppend: false })).toBe(false);
    const config = 'notes/tank/config.json';
    fs.writeFileSync(path.join(root, config), bytes);
    expect(await compare(config, prefix)).toBe(false);
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(await compare(name, unterminated, { strictTarget: false })).toBe(false);
    const unseparated = Buffer.concat([unterminated, Buffer.from('new record\n')]);
    fs.writeFileSync(target, unseparated);
    expect(await compare(name, unterminated)).toBe(false);
    expect(fs.readFileSync(target)).toEqual(unseparated);
  });

  test('observation CAS conflict is checked before baseline publication when requested', async () => {
    const root = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-observation-order-')));
    const notesDir = path.join(root, 'notes');
    const observation = 'notes/tank/observations/2026-01-02-observations.jsonl';
    const baseline = 'notes/tank/enclosure_baseline.json';
    const observationTarget = path.join(root, observation);
    fs.mkdirSync(path.dirname(observationTarget), { recursive: true });
    const live = Buffer.from('live append\n');
    fs.writeFileSync(observationTarget, live);
    const persist = jest.fn();
    const engine = makeEngine({ fs, path, fileTargetPath: (_, relative) => path.join(root, relative), baselinePersistence: persist });
    const writes = [{ path: baseline, action: 'write' }, { path: observation, observation_baseline: { exists: false } }];
    const entries = {
      [baseline]: { targetPath: path.join(root, baseline), buffer: Buffer.from('{}'), corrections: [] },
      [observation]: { targetPath: observationTarget, buffer: Buffer.from('restored\n'), corrections: [] }
    };
    await expect(engine.writeRestoreFiles({ notesDir, writes, preparedPlan: { entries }, observationWritesFirst: true }))
      .rejects.toMatchObject({ code: 'RESTORE_CONFLICT', filesWritten: [] });
    expect(persist).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, baseline))).toBe(false);
    expect(fs.readFileSync(observationTarget)).toEqual(live);
  });

  test('returns true when the destination already has the restored bytes', async () => {
    const bytes = Buffer.from('archive bytes');
    const engine = makeEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(bytes),
      fs: { readFileSync: jest.fn(() => Buffer.from(bytes)) }
    });
    await expect(engine.restoredFileMatches({ buffer: 'archive.zip', notesDir: '/notes', manifestPath: 'notes/a/config.json', legacyPathRewrites: [] })).resolves.toBe(true);
  });

  test('returns false when a checkpointed destination is missing', async () => {
    const missing = new Error('not found');
    missing.code = 'ENOENT';
    const engine = makeEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from('archive bytes')),
      fs: { readFileSync: jest.fn(() => { throw missing; }) }
    });

    await expect(engine.restoredFileMatches({
      buffer: 'archive.zip',
      notesDir: '/notes',
      manifestPath: 'notes/restored/config.json',
      legacyPathRewrites: []
    })).resolves.toBe(false);
  });

  test('matches a prepared canonical resume buffer without rereading the archive', async () => {
    const bytes = Buffer.from('canonical bytes');
    const readZipEntryBuffer = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer, fs: { readFileSync: jest.fn(() => Buffer.from(bytes)) } });
    await expect(engine.restoredFileMatches({ buffer: 'archive', notesDir: '/notes', manifestPath: 'notes/a/config.json', legacyPathRewrites: [], preparedBuffer: bytes })).resolves.toBe(true);
    expect(readZipEntryBuffer).not.toHaveBeenCalled();
  });

  test('prepares corrected archive bytes when no prepared buffer is supplied', async () => {
    const engine = makeEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from('raw')),
      correctLegacyJsonPaths: jest.fn(() => ({ text: 'corrected', corrections: [] })),
      fs: { readFileSync: jest.fn(() => Buffer.from('corrected')) }
    });
    await expect(engine.restoredFileMatches({ buffer: 'archive', notesDir: '/notes', manifestPath: 'notes/a/config.json', legacyPathRewrites: [{ from: 'a', to: 'b' }] })).resolves.toBe(true);
  });

  test('propagates a non-missing destination read failure', async () => {
    const unreadable = new Error('permission denied');
    unreadable.code = 'EACCES';
    const engine = makeEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from('archive bytes')),
      fs: { readFileSync: jest.fn(() => { throw unreadable; }) }
    });

    await expect(engine.restoredFileMatches({
      buffer: 'archive.zip',
      notesDir: '/notes',
      manifestPath: 'notes/restored/config.json',
      legacyPathRewrites: []
    })).rejects.toBe(unreadable);
  });
});

describe('createRestoreAudit / finalizeRestoreAudit / recordRestoreAuditFile', () => {
  test('createRestoreAudit counts only terrariums with an id', () => {
    const engine = makeEngine();
    const audit = engine.createRestoreAudit([{ id: 'a' }, { role: 'animal' }, null]);
    expect(audit.terrarium_count).toBe(1);
    expect(audit.observation_count).toBe(0);
    expect(audit.earliest_restored_date).toBeNull();
  });

  test('recordRestoreAuditFile tallies observations, reports, photos, and sensor history, tracking date ranges', () => {
    const engine = makeEngine();
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(audit, 'notes/a/observations/2026-01-05-observations.jsonl', Buffer.from('one\ntwo\n\n'));
    engine.recordRestoreAuditFile(audit, 'notes/a/observations/2026-02-01-monthly-report.json', Buffer.from('{}'));
    engine.recordRestoreAuditFile(audit, 'notes/a/photos/keeper.jpg', Buffer.from('img'));
    engine.recordRestoreAuditFile(audit, 'notes/a/sensors/2026-01-06-sensors.jsonl', Buffer.from('sensor'));
    expect(audit.observation_count).toBe(2);
    expect(audit.report_count).toBe(1);
    expect(audit.uploaded_image_count).toBe(1);
    expect(audit.sensor_history_day_count).toBe(1);
    expect(audit.earliest_restored_date).toBe('2026-01-05');
    expect(audit.latest_restored_date).toBe('2026-02-01');
  });

  test('recordRestoreAuditFile normalizes backslash path separators and ignores unrecognized paths', () => {
    const engine = makeEngine();
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(audit, 'notes\\a\\config.json', Buffer.from('{}'));
    expect(audit.observation_count).toBe(0);
    expect(audit.report_count).toBe(0);
  });

  test('recordRestoreAuditFile is a no-op when audit is falsy', () => {
    const engine = makeEngine();
    expect(() => engine.recordRestoreAuditFile(null, 'notes/a/config.json', Buffer.from('{}'))).not.toThrow();
  });

  test('restoreAuditDateFromPath (via recordRestoreAuditFile) recognizes uploaded_, quarterly, and yearly filename shapes', () => {
    const engine = makeEngine();
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(audit, 'notes/a/photos/uploaded_2026-03-04T12-00-00.jpg', Buffer.from('img'));
    expect(audit.earliest_restored_date).toBe('2026-03-04');
    const monthlyAudit = engine.createRestoreAudit([{ id: 'a' }]);
    // Deliberately a year-month (no day) shape so it can ONLY match the monthly-report regex, not
    // the general YYYY-MM-DD pattern checked earlier in restoreAuditDateFromPath.
    engine.recordRestoreAuditFile(monthlyAudit, 'notes/a/observations/2026-02-monthly-report.json', Buffer.from('{}'));
    expect(monthlyAudit.earliest_restored_date).toBe('2026-02-01');
    const quarterlyAudit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(quarterlyAudit, 'notes/a/observations/2026-Q2-quarterly-report.json', Buffer.from('{}'));
    expect(quarterlyAudit.earliest_restored_date).toBe('2026-04-01');
    const yearlyAudit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(yearlyAudit, 'notes/a/observations/2026-yearly-report.json', Buffer.from('{}'));
    expect(yearlyAudit.earliest_restored_date).toBe('2026-01-01');
  });

  test('addRestoreAuditDate (via recordRestoreAuditFile) ignores an invalid/unrecognized date shape', () => {
    const engine = makeEngine();
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    engine.recordRestoreAuditFile(audit, 'notes/a/observations/not-a-date-report.json', Buffer.from('{}'));
    expect(audit.report_count).toBe(1);
    expect(audit.earliest_restored_date).toBeNull();
  });

  test('finalizeRestoreAudit sets view_latest_data_date only when the latest data date is in the past', () => {
    const engine = makeEngine();
    const past = engine.createRestoreAudit([]);
    past.latest_data_date = '2020-01-01';
    expect(engine.finalizeRestoreAudit(past).view_latest_data_date).toBe('2020-01-01');

    const future = engine.createRestoreAudit([]);
    future.latest_data_date = '2099-01-01';
    expect(engine.finalizeRestoreAudit(future).view_latest_data_date).toBeNull();
  });

  test('finalizeRestoreAudit is a no-op passthrough for a falsy audit', () => {
    const engine = makeEngine();
    expect(engine.finalizeRestoreAudit(null)).toBeNull();
  });
});

describe('applyLegacyPathCorrectionsToBuffer', () => {
  test('corrects only valid path fields and preserves raw separators, broken UTF-8 and trailing bytes', () => {
    const engine = makeEngine(require('../lib/legacy-path-correction'));
    const file = 'notes/fern/observations/2026-01-01-observations.jsonl';
    const invalid = Buffer.concat([Buffer.from('{"image":"/old/p","note":"'), Buffer.from([255]), Buffer.from('"}')]);
    const prefix = Buffer.concat([invalid, Buffer.from('\r\n \t\r\n{"image":"/old/p",}\n')]);
    const bytes = root => Buffer.concat([prefix, Buffer.from(`{"image":"${root}/p","note":"/old/p"}\r\n`), invalid]);
    const rewrite = [{ from: '/old', to: '/new' }];
    const correct = (input, rules = rewrite) => engine.applyLegacyPathCorrectionsToBuffer(input, file, rules);
    expect(correct(bytes('/old'), [{ from: '/other', to: '/new' }])).toEqual({ buffer: bytes('/old'), corrections: [] });
    const result = correct(bytes('/old'));
    expect(result.buffer).toEqual(bytes('/new'));
    expect(result.corrections).toEqual([{ file, path: 'image', from: '/old/p', to: '/new/p', line: 4 }]);
    expect(correct(result.buffer)).toEqual({ buffer: result.buffer, corrections: [] });
    expect(engine.applyLegacyPathCorrectionsToBuffer(invalid, 'notes/fern/config.json', rewrite)).toEqual({ buffer: invalid, corrections: [] });
  });

  test('returns the buffer unchanged when there are no rewrites', () => {
    const engine = makeEngine();
    const buffer = Buffer.from('{"path":"old"}');
    const result = engine.applyLegacyPathCorrectionsToBuffer(buffer, 'notes/a/config.json', []);
    expect(result).toEqual({ buffer, corrections: [] });
  });

  test('returns the buffer unchanged for a non-json/jsonl manifest path even with rewrites', () => {
    const engine = makeEngine();
    const buffer = Buffer.from('binary data');
    const result = engine.applyLegacyPathCorrectionsToBuffer(buffer, 'notes/a/photos/keeper.jpg', [{ from: 'a', to: 'b' }]);
    expect(result).toEqual({ buffer, corrections: [] });
  });

  test('corrects a single JSON file, tagging each correction with the manifest path', () => {
    const correctLegacyJsonPaths = jest.fn(() => ({ text: '{"path":"new"}', corrections: [{ from: 'old', to: 'new' }] }));
    const engine = makeEngine({ correctLegacyJsonPaths });
    const result = engine.applyLegacyPathCorrectionsToBuffer(Buffer.from('{"path":"old"}'), 'notes/a/config.json', [{ from: 'old', to: 'new' }]);
    expect(result.buffer.toString('utf8')).toBe('{"path":"new"}');
    expect(result.corrections).toEqual([{ from: 'old', to: 'new', file: 'notes/a/config.json' }]);
  });

  test('corrects a JSONL file line-by-line, tagging each correction with its line number, preserving blank lines', () => {
    const correctLegacyJsonPaths = jest.fn(line => ({
      text: line.replace('old', 'new'),
      corrections: line.includes('old') ? [{ from: 'old', to: 'new' }] : []
    }));
    const engine = makeEngine({ correctLegacyJsonPaths });
    const input = Buffer.from('{"path":"old"}\n\n{"path":"old2"}\n'.replace('old2', 'old'));
    const result = engine.applyLegacyPathCorrectionsToBuffer(input, 'notes/a/data.jsonl', [{ from: 'old', to: 'new' }]);
    expect(result.buffer.toString('utf8')).toBe('{"path":"new"}\n\n{"path":"new"}\n');
    expect(result.corrections).toEqual([
      { from: 'old', to: 'new', line: 1, file: 'notes/a/data.jsonl' },
      { from: 'old', to: 'new', line: 3, file: 'notes/a/data.jsonl' }
    ]);
  });
});
