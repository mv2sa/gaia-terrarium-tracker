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
  const fakeFs = {
    constants: fs.constants,
    mkdirSync: jest.fn(),
    readFileSync: jest.fn(absent),
    realpathSync: jest.fn(absent),
    openSync: jest.fn(absent),
    closeSync: jest.fn(),
    fstatSync: jest.fn(),
    readlinkSync: jest.fn()
  };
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
    fs: { ...fakeFs, ...overrides.fs }
  });
}


describe('writeRestoreFiles', () => {
  test('restores a baseline pair once, preserving audit, corrections, checkpoints, and order', async () => {
    const contents = new Map([
      ['notes/a/enclosure_baseline.json', Buffer.from('{"image":"/old/a.jpg"}')],
      ['notes/a/enclosure_baseline.txt', Buffer.from('derived')]
    ]);
    const readZipEntryBuffer = jest.fn((archive, name) => Promise.resolve(contents.get(name)));
    const corrections = [{ from: '/old', to: '/new' }];
    const engine = makeEngine({
      readZipEntryBuffer,
      baselinePersistence: jest.fn(),
      correctLegacyJsonPaths: jest.fn(text => ({ text: text.replace('/old', '/new'), corrections }))
    });
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    const onFileWritten = jest.fn();
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir: '/notes',
      writes: [{ path: 'notes/a/enclosure_baseline.json' }, { path: 'notes/a/enclosure_baseline.txt' }],
      legacyPathRewrites: [{ from: '/old', to: '/new' }], audit, onFileWritten
    });
    expect(readZipEntryBuffer).toHaveBeenCalledTimes(2);
    expect(result.filesWritten).toEqual(['notes/a/enclosure_baseline.json', 'notes/a/enclosure_baseline.txt']);
    expect(result.legacyPathCorrections).toHaveLength(1);
    expect(onFileWritten.mock.calls).toEqual([[result.filesWritten[0]], [result.filesWritten[1]]]);
  });

  test('resumes baseline generations under lock and accounts checkpoints exactly once', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json';
    const markdownPath = 'notes/a/enclosure_baseline.txt';
    const contents = new Map([[jsonPath, Buffer.from('{"generation":2}')], [markdownPath, Buffer.from('derived v2')]]);
    const baselinePersistence = jest.fn(({ expectedJson, jsonContent, markdown }) => {
      expect(expectedJson).toEqual(Buffer.from('{"generation":2}'));
      expect(jsonContent.toString()).toBe('{"generation":2}');
      expect(markdown.toString()).toBe('derived v2');
    });
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    const audit = engine.createRestoreAudit([{ id: 'a' }]); const onFileWritten = jest.fn();
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: markdownPath }], legacyPathRewrites: [], audit,
      resumedBaselinePaths: new Set([jsonPath]), checkpointedBaselinePaths: new Set([jsonPath]), onFileWritten
    });
    expect(result.filesWritten).toEqual([jsonPath, markdownPath]);
    expect(onFileWritten.mock.calls).toEqual([[markdownPath]]);
    expect(baselinePersistence).toHaveBeenCalledTimes(1);
  });

  test('fails closed when an authority baseline sibling lacks a prepared plan entry', async () => {
    const engine = makeEngine({ authorityRestoreEnabled: true, readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from('{}')) });
    await expect(engine.writeRestoreFiles({
      buffer: 'archive', notesDir: '/notes',
      writes: [{ path: 'notes/a/enclosure_baseline.json' }], legacyPathRewrites: [],
      audit: engine.createRestoreAudit([]), preparedPlan: { entries: {} }
    })).rejects.toMatchObject({ code: 'BASELINE_PLAN_MISSING' });
  });

  test('uses the prepared authority baseline plan for all baseline siblings', async () => {
    const json = 'notes/a/enclosure_baseline.json';
    const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-plan-'));
    const plan = { entries: { [json]: { targetPath: path.join(notesDir, 'a/enclosure_baseline.json'), buffer: Buffer.from('{}'), corrections: [] } } };
    const engine = makeEngine({ authorityRestoreEnabled: true, fs, path, fileTargetPath: (_notes, rel) => path.join(notesDir, rel.replace(/^notes\//, '')), writeFileAtomic: jest.fn(), baselinePersistence: jest.fn() });
    const result = await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: json }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), preparedPlan: plan });
    expect(result.filesWritten).toEqual([json]);
    fs.rmSync(notesDir, { recursive: true, force: true });
  });

  test('reapplies exact pairs to clear leftover marker and exact JSON-only to retain quarantine', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json'; const markdownPath = 'notes/a/enclosure_baseline.txt';
    const contents = new Map([[jsonPath, Buffer.from('{}')], [markdownPath, Buffer.from('derived')]]);
    const baselinePersistence = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: markdownPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), resumedBaselinePaths: new Set([jsonPath, markdownPath]) });
    expect(baselinePersistence).toHaveBeenLastCalledWith(expect.objectContaining({ jsonContent: Buffer.from('{}'), markdown: Buffer.from('derived'), expectedJson: Buffer.from('{}') }));
    await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), resumedBaselinePaths: new Set([jsonPath]) });
    expect(baselinePersistence).toHaveBeenLastCalledWith(expect.objectContaining({ jsonContent: Buffer.from('{}'), markdown: undefined, expectedJson: Buffer.from('{}') }));
  });

  test('restores an archived marker generation without writing null Markdown', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json'; const markdownPath = 'notes/a/enclosure_baseline.txt';
    const markerPath = `${markdownPath}.regeneration-required`;
    const contents = new Map([[jsonPath, Buffer.from('{}')], [markdownPath, Buffer.from('stale')], [markerPath, Buffer.from('pending')]]);
    const baselinePersistence = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    const result = await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: markdownPath }, { path: markerPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]) });
    expect(baselinePersistence).toHaveBeenCalledWith(expect.objectContaining({ jsonContent: Buffer.from('{}'), markdown: undefined }));
    expect(result.filesWritten).toEqual([jsonPath]);
  });

  test('ignores a legacy marker-only baseline archive entry', async () => {
    const markerPath = 'notes/a/enclosure_baseline.txt.regeneration-required';
    const baselinePersistence = jest.fn(); const onFileWritten = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from('pending')), baselinePersistence });
    const result = await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: markerPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), onFileWritten });
    expect(result.filesWritten).toEqual([]); expect(baselinePersistence).not.toHaveBeenCalled(); expect(onFileWritten).not.toHaveBeenCalled();
  });

  test('fails resumed baseline generation when JSON changes before the lock', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json'; const markdownPath = 'notes/a/enclosure_baseline.txt';
    const contents = new Map([[jsonPath, Buffer.from('{"generation":2}')], [markdownPath, Buffer.from('derived')]]);
    const conflict = Object.assign(new Error('changed'), { code: 'BASELINE_EPOCH_CONFLICT' });
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence: jest.fn(() => { throw conflict; }) });
    await expect(engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: markdownPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), resumedBaselinePaths: new Set([jsonPath]) })).rejects.toBe(conflict);
  });

  test('synchronous restore fails 409 when preview-absent baseline JSON appears before the lock', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json'; const contents = new Map([[jsonPath, Buffer.from('{}')]]);
    const conflict = Object.assign(new Error('changed'), { code: 'BASELINE_EPOCH_CONFLICT' });
    const baselinePersistence = jest.fn(options => { expect(options.expectedJson).toBeNull(); throw conflict; });
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    await expect(engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath, action: 'write' }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]) }))
      .rejects.toMatchObject({ code: 'RESTORE_CONFLICT', status: 409, fileConflicts: [jsonPath] });
  });
  test('Markdown-only restore revalidates JSON inside persistence and fails before writing', async () => {
    const markdownPath = 'notes/a/enclosure_baseline.txt'; const contents = new Map([[markdownPath, Buffer.from('legacy')]]);
    const baselinePersistence = jest.fn(options => options.beforeWrite({ jsonExists: true }));
    const fsMock = { mkdirSync: jest.fn(), existsSync: jest.fn(() => false) };
    const engine = makeEngine({ fs: fsMock, readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    await expect(engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: markdownPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]) }))
      .rejects.toMatchObject({ code: 'RESTORE_CONFLICT', fileConflicts: [markdownPath] });
  });
  test('restores legacy Markdown-only baseline when no JSON exists', async () => {
    const markdownPath = 'notes/a/enclosure_baseline.txt'; const contents = new Map([[markdownPath, Buffer.from('legacy')]]);
    const baselinePersistence = jest.fn(options => options.beforeWrite({ jsonExists: false }));
    const fsMock = { mkdirSync: jest.fn(), existsSync: jest.fn(() => false) };
    const onFileWritten = jest.fn();
    const engine = makeEngine({ fs: fsMock, readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence });
    const result = await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: markdownPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), onFileWritten });
    expect(result.filesWritten).toEqual([markdownPath]);
    expect(onFileWritten).toHaveBeenCalledWith(markdownPath);
  });

  test('accounts authoritative JSON when derived baseline persistence fails', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json'; const contents = new Map([[jsonPath, Buffer.from('{}')]]);
    const error = Object.assign(new Error('derived'), { authoritativeCommitted: true });
    const onFileWritten = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence: jest.fn(() => { throw error; }) });
    await expect(engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]), onFileWritten })).rejects.toBe(error);
    expect(onFileWritten).toHaveBeenCalledWith(jsonPath);
  });
  test('rejects Markdown-only restore before unrelated files and accounts marker-only groups', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json';
    const markdownPath = 'notes/a/enclosure_baseline.txt';
    const markerPath = `${markdownPath}.regeneration-required`;
    const contents = new Map([[markdownPath, Buffer.from('legacy')], [markerPath, Buffer.from('pending')]]);
    const fsMock = { mkdirSync: jest.fn(), existsSync: jest.fn(file => file.endsWith('enclosure_baseline.json')) };
    const engine = makeEngine({ fs: fsMock, readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(contents.get(name))), baselinePersistence: jest.fn() });
    const audit = engine.createRestoreAudit([]);
    await expect(engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: 'notes/a/config.json' }, { path: markdownPath }], legacyPathRewrites: [], audit })).rejects.toMatchObject({ code: 'RESTORE_CONFLICT', filesWritten: [] });
    fsMock.existsSync.mockReturnValue(false);
    const markerOnly = await engine.writeRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: markerPath }], legacyPathRewrites: [], audit: engine.createRestoreAudit([]) });
    expect(markerOnly.filesWritten).toEqual([]);
  });
  test('writes every file, records the audit, and calls the optional onFileWritten checkpoint', async () => {
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from('file contents'));
    const writeFileAtomic = jest.fn();
    const engine = makeEngine({ readZipEntryBuffer, writeFileAtomic });
    const audit = engine.createRestoreAudit([{ id: 'a' }]);
    const onFileWritten = jest.fn();

    const result = await engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir: '/notes',
      writes: [{ path: 'notes/a/photos/keeper.jpg' }, { path: 'notes/a/config.json' }],
      legacyPathRewrites: [],
      audit,
      onFileWritten
    });

    expect(result.filesWritten).toEqual(['notes/a/photos/keeper.jpg', 'notes/a/config.json']);
    expect(result.legacyPathCorrections).toEqual([]);
    expect(writeFileAtomic).toHaveBeenCalledTimes(2);
    expect(onFileWritten).toHaveBeenCalledTimes(2);
    expect(onFileWritten).toHaveBeenNthCalledWith(1, 'notes/a/photos/keeper.jpg');
    expect(audit.uploaded_image_count).toBe(1);
  });

  test('works with no onFileWritten callback provided', async () => {
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from('data'));
    const engine = makeEngine({ readZipEntryBuffer });
    const audit = engine.createRestoreAudit([]);

    const result = await engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir: '/notes',
      writes: [{ path: 'notes/a/config.json' }],
      legacyPathRewrites: [],
      audit
    });
    expect(result.filesWritten).toEqual(['notes/a/config.json']);
  });

  test('propagates a symlink-safety failure from assertNoSymlinkPathComponents', async () => {
    const assertNoSymlinkPathComponents = jest.fn(() => {
      throw new Error('symlink detected');
    });
    const engine = makeEngine({ assertNoSymlinkPathComponents });
    const audit = engine.createRestoreAudit([]);
    await expect(engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir: '/notes',
      writes: [{ path: 'notes/a/config.json' }],
      legacyPathRewrites: [],
      audit
    })).rejects.toThrow('symlink detected');
  });

  test('defends auth.db before any write via assertNotAuthProtectedPath', async () => {
    const notesDir = trackTempDir(path.join(os.tmpdir(), 'restore-apply-auth-protect-'));
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true });
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from('malicious'));
    const writeFileAtomic = jest.fn();
    const { fileTargetPath } = require('../lib/restore-preview');
    const engine = createRestoreApplyEngine({
      readZipEntryBuffer,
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
      fileTargetPath,
      assertNoSymlinkPathComponents: jest.fn(),
      assertNotAuthProtectedPath,
      writeFileAtomic,
      fs,
      path
    });
    const audit = engine.createRestoreAudit([]);
    await expect(engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir,
      writes: [{ path: 'notes/auth/auth.db' }],
      legacyPathRewrites: [],
      audit
    })).rejects.toThrow(AuthProtectedPathError);
    expect(writeFileAtomic).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(notesDir, 'auth', 'auth.db'))).toBe(false);
  });

  test('defends setup-token.txt and local-auth.json before any write', async () => {
    const notesDir = trackTempDir(path.join(os.tmpdir(), 'restore-apply-auth-protect-'));
    fs.writeFileSync(path.join(notesDir, 'setup-token.txt'), 'secret', { mode: 0o600 });
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'auth', 'local-auth.json'), '{}', { mode: 0o600 });
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from('malicious'));
    const writeFileAtomic = jest.fn();
    const { fileTargetPath } = require('../lib/restore-preview');
    const engine = createRestoreApplyEngine({
      readZipEntryBuffer,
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
      fileTargetPath,
      assertNoSymlinkPathComponents: jest.fn(),
      assertNotAuthProtectedPath,
      writeFileAtomic,
      fs,
      path
    });
    const audit = engine.createRestoreAudit([]);
    await expect(engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir,
      writes: [{ path: 'notes/setup-token.txt' }, { path: 'notes/auth/local-auth.json' }],
      legacyPathRewrites: [],
      audit
    })).rejects.toThrow(AuthProtectedPathError);
    expect(writeFileAtomic).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(notesDir, 'setup-token.txt'), 'utf8')).toBe('secret');
  });

  test('defends auth.db and all auth sidecar files before any write', async () => {
    const notesDir = trackTempDir(path.join(os.tmpdir(), 'restore-apply-auth-protect-sidecars-'));
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'auth', 'auth.db'), 'sqlite', { mode: 0o600 });
    fs.writeFileSync(path.join(notesDir, 'auth', 'oracle-providers.json'), '{}', { mode: 0o600 });
    fs.writeFileSync(path.join(notesDir, 'auth', 'oracle-ledger.json'), '{}', { mode: 0o600 });
    fs.writeFileSync(path.join(notesDir, 'auth', 'recovery-transaction.json'), '{}', { mode: 0o600 });
    const readZipEntryBuffer = jest.fn().mockResolvedValue(Buffer.from('malicious'));
    const writeFileAtomic = jest.fn();
    const { fileTargetPath } = require('../lib/restore-preview');
    const engine = createRestoreApplyEngine({
      readZipEntryBuffer,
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
      fileTargetPath,
      assertNoSymlinkPathComponents: jest.fn(),
      assertNotAuthProtectedPath,
      writeFileAtomic,
      fs,
      path
    });
    const audit = engine.createRestoreAudit([]);
    await expect(engine.writeRestoreFiles({
      buffer: 'archive-path',
      notesDir,
      writes: [
        { path: 'notes/auth/auth.db' },
        { path: 'notes/auth/oracle-providers.json' },
        { path: 'notes/auth/oracle-ledger.json' },
        { path: 'notes/auth/recovery-transaction.json' }
      ],
      legacyPathRewrites: [],
      audit
    })).rejects.toThrow(AuthProtectedPathError);
    expect(writeFileAtomic).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(notesDir, 'auth', 'auth.db'))).toBe(true);
  });
});

describe('writeRestoreFiles observation compare-and-swap (issue #238)', () => {
  const { sha256Hex } = require('../lib/archive-helper');
  const { fileTargetPath } = require('../lib/restore-preview');
  const OBS = 'notes/terr/observations/2026-07-10-observations.jsonl';

  // A real-fs engine: observation targets flow through the shared observation-lock store (real IO),
  // while non-observation collaborators stay as harmless no-op fakes.
  function realEngine(archiveBytes) {
    return createRestoreApplyEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(archiveBytes)),
      correctLegacyJsonPaths: jest.fn((text) => ({ text, corrections: [] })),
      getRegistryTerrariums: registry => (Array.isArray(registry?.terrariums) ? registry.terrariums : []),
      isValidTrendDate: () => true,
      getLocalDateStr: () => '2026-07-10',
      RestorePreviewError: class extends Error {},
      fileTargetPath,
      assertNoSymlinkPathComponents: jest.fn(),
      assertNotAuthProtectedPath: jest.fn(),
      writeFileAtomic: jest.fn(),
      fs,
      path
    });
  }

  function freshNotesDir() {
    const notesDir = trackTempDir(path.join(os.tmpdir(), 'restore-cas-'));
    fs.mkdirSync(path.join(notesDir, 'terr', 'observations'), { recursive: true });
    return notesDir;
  }
  const obsPath = notesDir => path.join(notesDir, 'terr', 'observations', '2026-07-10-observations.jsonl');
  const baselineOf = buf => ({ exists: true, sha256: sha256Hex(buf) });

  test('replaces the observation log when its current bytes still match the captured baseline', async () => {
    const notesDir = freshNotesDir();
    const current = Buffer.from('{"image":"a.jpg"}\n');
    fs.writeFileSync(obsPath(notesDir), current);
    const engine = realEngine('{"image":"a.jpg","restored":true}\n');
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir,
      writes: [{ path: OBS, observation_baseline: baselineOf(current) }],
      legacyPathRewrites: [], audit: engine.createRestoreAudit([])
    });
    expect(result.filesWritten).toEqual([OBS]);
    expect(fs.readFileSync(obsPath(notesDir), 'utf8')).toBe('{"image":"a.jpg","restored":true}\n');
  });

  test('writes a new observation log when the baseline recorded it as absent and it is still absent', async () => {
    const notesDir = freshNotesDir();
    const engine = realEngine('{"image":"new.jpg"}\n');
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir,
      writes: [{ path: OBS, observation_baseline: { exists: false, sha256: null } }],
      legacyPathRewrites: [], audit: engine.createRestoreAudit([])
    });
    expect(result.filesWritten).toEqual([OBS]);
    expect(fs.readFileSync(obsPath(notesDir), 'utf8')).toBe('{"image":"new.jpg"}\n');
  });

  test('fail-stops with RESTORE_CONFLICT when a concurrent append changed the log since preview, preserving the append and writing no later files', async () => {
    const notesDir = freshNotesDir();
    const previewed = Buffer.from('{"image":"a.jpg"}\n');
    // A live/Python writer appended a NEW observation after the baseline was captured.
    const afterConcurrentAppend = Buffer.from('{"image":"a.jpg"}\n{"image":"camera-frame.jpg"}\n');
    fs.writeFileSync(obsPath(notesDir), afterConcurrentAppend);
    const engine = realEngine('{"image":"a.jpg","restored":true}\n');
    const laterFile = { path: 'notes/terr/config.json' };
    let thrown;
    try {
      await engine.writeRestoreFiles({
        buffer: 'archive', notesDir,
        writes: [{ path: OBS, observation_baseline: baselineOf(previewed) }, laterFile],
        legacyPathRewrites: [], audit: engine.createRestoreAudit([])
      });
    } catch (err) { thrown = err; }
    expect(thrown).toMatchObject({ code: 'RESTORE_CONFLICT', status: 409, fileConflicts: [OBS], filesWritten: [] });
    // The concurrent append is intact and the later file was never written.
    expect(fs.readFileSync(obsPath(notesDir), 'utf8')).toBe(afterConcurrentAppend.toString());
    expect(fs.existsSync(path.join(notesDir, 'terr', 'config.json'))).toBe(false);
  });

  test('idempotent resume: proceeds without conflict when the log already holds exactly the restored bytes', async () => {
    const notesDir = freshNotesDir();
    const restored = '{"image":"a.jpg","restored":true}\n';
    fs.writeFileSync(obsPath(notesDir), restored); // crash after replace, before checkpoint
    const engine = realEngine(restored);
    // Baseline is the PRE-restore state, which no longer matches; the exact-bytes escape hatch applies.
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir,
      writes: [{ path: OBS, observation_baseline: baselineOf(Buffer.from('{"image":"a.jpg"}\n')) }],
      legacyPathRewrites: [], audit: engine.createRestoreAudit([])
    });
    expect(result.filesWritten).toEqual([OBS]);
    expect(fs.readFileSync(obsPath(notesDir), 'utf8')).toBe(restored);
  });

  test('fails closed when an observation target carries no captured baseline', async () => {
    const notesDir = freshNotesDir();
    fs.writeFileSync(obsPath(notesDir), '{"image":"a.jpg"}\n');
    const engine = realEngine('{"restored":true}\n');
    await expect(engine.writeRestoreFiles({
      buffer: 'archive', notesDir,
      writes: [{ path: OBS }], // no observation_baseline
      legacyPathRewrites: [], audit: engine.createRestoreAudit([])
    })).rejects.toMatchObject({ code: 'RESTORE_CONFLICT' });
  });

  test('uses the persisted observationBaselines override (job resume) instead of each file\'s own baseline', async () => {
    const notesDir = freshNotesDir();
    const current = Buffer.from('{"image":"a.jpg"}\n');
    fs.writeFileSync(obsPath(notesDir), current);
    const engine = realEngine('{"restored":true}\n');
    // The per-file baseline is deliberately wrong/absent; the override map is what must be honored.
    const result = await engine.writeRestoreFiles({
      buffer: 'archive', notesDir,
      writes: [{ path: OBS, observation_baseline: { exists: false, sha256: null } }],
      observationBaselines: { [OBS]: baselineOf(current) },
      legacyPathRewrites: [], audit: engine.createRestoreAudit([])
    });
    expect(result.filesWritten).toEqual([OBS]);
    expect(fs.readFileSync(obsPath(notesDir), 'utf8')).toBe('{"restored":true}\n');
  });
});

describe('authority-enabled restore preflight', () => {
  const legacy = { resident: { id: 'r1', name: 'Keeper', species: 'gecko', active: true }, residents: [{ id: 'r1', name: 'Keeper', species: 'gecko', active: true }], primary_resident_id: 'r1' };
  const emptyLegacy = { residents: [], primary_resident_id: null };
  const makeAuthorityEngine = (overrides = {}) => makeEngine({
    authorityRestoreEnabled: true,
    generateBaselineMarkdown: authority => `# ${authority.primary_resident_id || 'empty'}\n`,
    ...overrides
  });

  test.each([legacy, emptyLegacy])('canonicalizes legacy baseline bytes (%j)', async value => {
    const jsonPath = 'notes/new/enclosure_baseline.json';
    const engine = makeAuthorityEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(value))) });
    const incoming = [{ id: 'new', role: 'animal' }];
    const result = await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], incomingTerrariums: incoming, requireBaselineFor: new Set(['new']), migrationInstant: '2026-08-12T00:00:00.000Z' });
    const canonical = JSON.parse(result.entries[jsonPath].buffer);
    expect(canonical.schema_version).toBe(2);
    expect(incoming[0].resident).toBe(value === legacy ? 'Keeper' : undefined);
  });

  test.each([
    ['string', value => `markdown:${value.primary_resident_id}`],
    ['buffer', value => Buffer.from(`markdown:${value.primary_resident_id}`)],
    ['fallback', undefined]
  ])('uses generated Markdown %s and preserves fallback bytes', async (_label, generator) => {
    const jsonPath = 'notes/new/enclosure_baseline.json'; const txtPath = 'notes/new/enclosure_baseline.txt';
    const reads = new Map([[jsonPath, Buffer.from(JSON.stringify(legacy))], [txtPath, Buffer.from('archived markdown')] ]);
    const engine = makeAuthorityEngine({ generateBaselineMarkdown: generator, readZipEntryBuffer: jest.fn((_a, p) => Promise.resolve(reads.get(p))) });
    const result = await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: txtPath }], incomingTerrariums: [{ id: 'new' }], migrationInstant: '2026-08-12T00:00:00.000Z' });
    expect(result.entries[txtPath].buffer.toString()).toBe(generator ? `markdown:r1` : 'archived markdown');
  });

  test('sets and clears resident/species aliases, requires baselines only for created IDs, and leaves legacy bytes alone when disabled', async () => {
    const jsonPath = 'notes/new/enclosure_baseline.json';
    const reads = jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(emptyLegacy)));
    const engine = makeAuthorityEngine({ readZipEntryBuffer: reads });
    const incoming = [{ id: 'new', resident: 'stale', species: 'stale' }, { id: 'existing', resident: 'keep' }];
    await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], incomingTerrariums: incoming, requireBaselineFor: new Set(['new']), migrationInstant: '2026-08-12T00:00:00.000Z' });
    expect(incoming[0]).not.toHaveProperty('resident'); expect(incoming[1].resident).toBe('keep');
    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [], incomingTerrariums: [{ id: 'reference', role: 'reference' }], requireBaselineFor: new Set() })).resolves.toEqual({ entries: {} });
    const disabled = makeEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(legacy))) });
    const untouched = await disabled.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], incomingTerrariums: [{ id: 'new' }] });
    expect(untouched.entries[jsonPath].buffer.toString()).toBe(JSON.stringify(legacy));
  });

  test('covers omitted planner defaults and incoming primary resident aliases', async () => {
    const jsonPath = 'notes/new/enclosure_baseline.json';
    const engine = makeAuthorityEngine({
      readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(legacy)))
    });
    const incoming = [{ id: 'new', role: 'animal' }];
    const result = await engine.preflightRestoreFiles({
      buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], incomingTerrariums: incoming, migrationInstant: '2026-08-12T00:00:00.000Z'
    });
    expect(JSON.parse(result.entries[jsonPath].buffer).schema_version).toBe(2);
    expect(incoming[0]).toMatchObject({ resident: 'Keeper', species: 'gecko' });
  });

  test('covers authority planner with no incoming terrarium and a primary id with no matching resident', async () => {
    const jsonPath = 'notes/new/enclosure_baseline.json';
    const value = { residents: [], primary_resident_id: null };
    const engine = makeAuthorityEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(value))) });
    const incoming = [{ id: 'new', resident: 'stale', species: 'stale' }];
    await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }], incomingTerrariums: incoming, migrationInstant: '2026-08-12T00:00:00.000Z' });
    expect(incoming[0]).not.toHaveProperty('resident');
    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [] })).resolves.toEqual({ entries: {} });
  });

  test('handles Markdown-only groups, no matching incoming row, and primary alias fallbacks', async () => {
    const jsonPath = 'notes/solo/enclosure_baseline.json';
    const txtPath = 'notes/solo/enclosure_baseline.txt';
    const idOnly = { resident: { id: 'r1', active: true }, residents: [{ id: 'r1', active: true }], primary_resident_id: 'r1' };
    const reads = new Map([[jsonPath, Buffer.from(JSON.stringify(idOnly))], [txtPath, Buffer.from('archived')]]);
    const generator = jest.fn(authority => `# ${authority.primary_resident_id}`);
    const engine = makeAuthorityEngine({ generateBaselineMarkdown: generator, readZipEntryBuffer: jest.fn((_archive, file) => Promise.resolve(reads.get(file))) });
    const incoming = [{ id: 'solo' }];
    await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: txtPath }], incomingTerrariums: incoming, migrationInstant: '2026-08-12T00:00:00.000Z' });
    expect(incoming[0]).toMatchObject({ resident: 'r1', species: '' });

    await engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: txtPath }], incomingTerrariums: [], migrationInstant: '2026-08-12T00:00:00.000Z' });
    expect(generator).toHaveBeenLastCalledWith(expect.any(Object), { id: 'solo' });

    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: txtPath }], incomingTerrariums: [], migrationInstant: '2026-08-12T00:00:00.000Z' })).resolves.toHaveProperty('entries');
  });

  test.each([
    [JSON.stringify({ schema_version: 1 }), 'BASELINE_MALFORMED'],
    [JSON.stringify({ schema_version: 2 }), 'BASELINE_MALFORMED'],
    ['not json', 'BASELINE_MALFORMED']
  ])('rejects malformed or unsupported authority planner input', async (bytes, code) => {
    const engine = makeAuthorityEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(bytes)) });
    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: 'notes/a/enclosure_baseline.json' }], incomingTerrariums: [{ id: 'a' }] })).rejects.toMatchObject({ code });
  });

  test('rejects missing required baseline and accepts an already-valid v1 baseline', async () => {
    const valid = { schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: 'Etc/UTC', provenance: { source: 'residentless-creation' } };
    valid.context_epoch = contextEpoch(valid);
    const engine = makeAuthorityEngine({ readZipEntryBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(valid))) });
    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [], incomingTerrariums: [{ id: 'created' }], requireBaselineFor: new Set(['created']) })).rejects.toMatchObject({ code: 'BASELINE_MISSING' });
    await expect(engine.preflightRestoreFiles({ buffer: 'archive', notesDir: '/notes', writes: [{ path: 'notes/a/enclosure_baseline.json' }], incomingTerrariums: [{ id: 'a' }] })).resolves.toHaveProperty('entries');
  });

  test('plans authority groups with false sides and aliases only an incoming primary resident', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json';
    const value = { ...emptyLegacy };
    const reads = new Map([[jsonPath, Buffer.from(JSON.stringify(value))]]);
    const markdown = jest.fn(() => '# derived');
    const engine = makeAuthorityEngine({
      generateBaselineMarkdown: markdown,
      readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(reads.get(name)))
    });
    const incoming = [{ id: 'a', resident: 'stale', species: 'stale' }];
    const result = await engine.preflightRestoreFiles({
      buffer: 'archive', notesDir: '/notes',
      writes: [{ path: jsonPath }], incomingTerrariums: incoming,
      migrationInstant: '2026-08-12T00:00:00.000Z'
    });
    expect(result.entries[jsonPath].buffer).toEqual(expect.any(Buffer));
    expect(incoming[0]).not.toHaveProperty('resident');
    expect(markdown).not.toHaveBeenCalled();
  });

  test('regenerates Markdown for a JSON and Markdown authority group', async () => {
    const jsonPath = 'notes/a/enclosure_baseline.json';
    const txtPath = 'notes/a/enclosure_baseline.txt';
    const reads = new Map([[jsonPath, Buffer.from(JSON.stringify(legacy))], [txtPath, Buffer.from('old')]]);
    const engine = makeAuthorityEngine({
      generateBaselineMarkdown: authority => Buffer.from(`primary:${authority.primary_resident_id}`),
      readZipEntryBuffer: jest.fn((_archive, name) => Promise.resolve(reads.get(name)))
    });
    const result = await engine.preflightRestoreFiles({
      buffer: 'archive', notesDir: '/notes', writes: [{ path: jsonPath }, { path: txtPath }],
      incomingTerrariums: [{ id: 'a' }], migrationInstant: '2026-08-12T00:00:00.000Z'
    });
    expect(result.entries[txtPath].buffer.toString()).toBe('primary:r1');
  });
});
