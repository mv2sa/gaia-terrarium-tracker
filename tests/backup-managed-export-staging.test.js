'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createBackupManagedExportStaging, managedExportJobFilePaths, openPrivateStagingRoot,
  readPrivateFileAtRoot, parseReceipt } = require('../lib/backup-managed-export-staging');
const { publishCreateOnly } = require('../lib/backup-key-file-publication');
const { createStrictManagedBackupKeys, mountOwnerBackup, selectionFor } = require('./helpers/backup-managed-owner-test-harness');

const fixtures = createRoutesBackupFixtures('backup_managed_export_staging');
const passphrase = Buffer.from('A'.repeat(43), 'utf8');
const selection = selectionFor(passphrase);

beforeEach(() => { fixtures.resetFixtures(); fixtures.fs.chmodSync(fixtures.testDir, 0o700); });
afterEach(() => jest.restoreAllMocks());
afterAll(() => fixtures.cleanTestDir());

function createExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) {
      const task = new Promise((resolve, reject) => setImmediate(() => {
        try { Promise.resolve(fn()).then(resolve, reject); }
        catch (error) { reject(error); }
      }));
      pending.push(task);
      return task;
    },
    async settle() { await Promise.all(pending); }
  };
}

function exportRequest(client, encryption = selection, extra = {}) {
  return client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner')
    .send({ format_version: 2, terrariums: ['primary'], categories: ['core'], ...extra, encryption });
}

function privateStaging(label, options = {}) {
  const parent = createPrivateFixtureScratch(`${label}-`);
  const stagingDir = path.join(parent, 'backup-export-staging');
  const now = { value: options.now || 1000 };
  const create = extra => createBackupManagedExportStaging({ stagingDir, nowFn: () => now.value,
    ttlMs: options.ttlMs ?? 90_000, ...extra });
  return { parent, stagingDir, now, create, cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
}

function uuidForVersion(version, serial) {
  return `00000000-0000-${version}000-8000-${String(serial).padStart(12, '0')}`;
}

function seedSettledReceipt(manager, jobId, bytes = Buffer.from('generated encrypted archive bytes')) {
  const selected = { ...selection, expectedRevision: selection.expectedRevision };
  const paths = manager.reserve(jobId, selected);
  fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const archive = { path: paths.archivePath, size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  manager.publishCompletion({ jobId, selection: selected, archive, completedAt: 1000 });
  return { paths, archive };
}

test('managed staging refuses an unsafe pre-existing root without chmod or adoption', () => {
  const staging = privateStaging('managed-root-unsafe');
  try {
    expect(() => createBackupManagedExportStaging({ stagingDir: 'relative-staging' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    fs.mkdirSync(staging.stagingDir, { mode: 0o755 });
    fs.chmodSync(staging.stagingDir, 0o755);
    expect(() => staging.create().initialize()).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(fs.lstatSync(staging.stagingDir).mode & 0o777).toBe(0o755);
  } finally { staging.cleanup(); }
});

test('managed staging rejects a same-UID writable non-sticky ancestor before creating its leaf', () => {
  const staging = privateStaging('managed-ancestor-unsafe');
  const unsafeParent = path.join(staging.parent, 'unsafe-parent');
  const target = path.join(unsafeParent, 'backup-export-staging');
  const stickyParent = path.join(staging.parent, 'unsafe-user-sticky-parent');
  const stickyTarget = path.join(stickyParent, 'backup-export-staging');
  try {
    fs.mkdirSync(unsafeParent, { mode: 0o700 });
    fs.chmodSync(unsafeParent, 0o777);
    const manager = createBackupManagedExportStaging({ stagingDir: target });
    expect(() => manager.initialize()).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(fs.lstatSync(unsafeParent).mode & 0o777).toBe(0o777);
    expect(fs.existsSync(target)).toBe(false);
    fs.mkdirSync(stickyParent, { mode: 0o700 });
    fs.chmodSync(stickyParent, 0o1777);
    const stickyManager = createBackupManagedExportStaging({ stagingDir: stickyTarget });
    expect(() => stickyManager.initialize()).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(fs.lstatSync(stickyParent).mode & 0o7777).toBe(0o1777);
    expect(fs.existsSync(stickyTarget)).toBe(false);
  } finally { staging.cleanup(); }
});

test('managed manager rejects invalid selection and job identities, active cleanup, and duplicate ownership', () => {
  const staging = privateStaging('managed-manager-ownership');
  const orphan = privateStaging('managed-manager-uncached-cleanup');
  try {
    const manager = staging.create();
    manager.initialize();
    expect(() => manager.reserve('not-a-uuid', selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => manager.reserve(uuidForVersion(7, 800), selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => manager.reserve('00000000-0000-4000-8000-000000000807', { ...selection, extra: true }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    for (const invalidSelection of [
      { ...selection, modelId: uuidForVersion(0, 801) },
      { ...selection, modelId: uuidForVersion(9, 802) },
      { ...selection, modelId: '00000000-0000-7000-c000-000000000803' },
      { ...selection, modelId: '01890F3E-7C00-7000-8000-000000000804' },
      { ...selection, keyId: 'not-a-uuid' },
      { ...selection, keyId: '../00000000-0000-7000-8000-000000000805' }
    ]) {
      expect(() => manager.reserve('00000000-0000-4000-8000-000000000807', invalidSelection))
        .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    }
    expect(manager.state()).toMatchObject({ blocked: false, activeJobs: 0 });
    const jobId = '00000000-0000-4000-8000-000000000808';
    manager.reserve(jobId, selection);
    expect(manager.state().activeJobs).toBe(1);
    expect(manager.cleanupExpired()).toBe(true);
    expect(manager.cleanupJob(jobId)).toBe(false);
    expect(() => manager.reserve(jobId, selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
    expect(manager.failJob(jobId, true)).toBe(false);
    expect(manager.state().activeJobs).toBe(0);
    const orphanManager = orphan.create();
    orphanManager.initialize();
    expect(orphanManager.cleanupJob('00000000-0000-4000-8000-000000000813')).toBe(false);
    expect(orphanManager.state().blocked).toBe(true);
    const missingLease = privateStaging('managed-manager-no-download-receipt');
    try {
      const noReceipt = missingLease.create();
      noReceipt.initialize();
      expect(() => noReceipt.acquireDownload('00000000-0000-4000-8000-000000000819', selection))
        .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
      expect(noReceipt.state().blocked).toBe(true);
    } finally { missingLease.cleanup(); }
  } finally { staging.cleanup(); orphan.cleanup(); }
});

test('canonical selection UUID versions 1 through 8 survive receipt publication and a settled restart', () => {
  const staging = privateStaging('managed-selection-uuid-versions');
  const selections = [];
  try {
    const manager = staging.create();
    manager.initialize();
    for (let version = 1; version <= 8; version++) {
      const jobId = `00000000-0000-4000-8000-${String(840 + version).padStart(12, '0')}`;
      const selected = { ...selection, modelId: uuidForVersion(version, 700 + version),
        keyId: uuidForVersion(version, 800 + version) };
      const paths = manager.reserve(jobId, selected);
      const bytes = Buffer.from(`generated archive for selection UUID v${version}`);
      fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
      const archive = { path: paths.archivePath, size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      manager.publishCompletion({ jobId, selection: selected, archive, completedAt: 1000 });
      expect(JSON.parse(fs.readFileSync(paths.receiptPath, 'utf8')).selection).toEqual(selected);
      selections.push({ jobId, selected, paths });
    }

    const restartedManager = staging.create();
    expect(restartedManager.initialize()).toMatchObject({ blocked: false, settledJobs: 8, activeJobs: 0 });
    for (const { jobId, selected } of selections) {
      expect(restartedManager.acquireDownload(jobId, selected)).toBe(true);
      expect(restartedManager.releaseDownload(jobId)).toBe(true);
    }
    expect(restartedManager.state()).toMatchObject({ blocked: false, settledJobs: 8, downloadHolds: 0 });
  } finally { staging.cleanup(); }
});

test('manager initialization, reservation collisions, failure settlement, and blocked cleanup remain fail closed', () => {
  const staging = privateStaging('managed-manager-public-edge');
  const invalid = privateStaging('managed-manager-invalid-completion');
  const active = privateStaging('managed-manager-active-download');
  try {
    const manager = staging.create();
    expect(manager.initialize().blocked).toBe(false);
    expect(manager.initialize()).toMatchObject({ initialized: true, blocked: false });
    const settledWithoutArtifacts = '00000000-0000-4000-8000-000000000823';
    expect(manager.failJob(settledWithoutArtifacts)).toBe(true);

    const collision = '00000000-0000-4000-8000-000000000824';
    const collisionPaths = manager.filePaths(collision);
    fs.writeFileSync(collisionPaths.archivePath, 'generated collision evidence', { mode: 0o600 });
    expect(() => manager.reserve(collision, selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
    expect(manager.cleanupExpired()).toBe(true);
    expect(() => manager.assertAvailable())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => manager.acquireDownload(collision, selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(fs.existsSync(collisionPaths.archivePath)).toBe(true);

    const invalidManager = invalid.create();
    invalidManager.initialize();
    expect(() => invalidManager.publishCompletion())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(invalidManager.state().blocked).toBe(true);

    const activeManager = active.create();
    activeManager.initialize();
    const activeId = '00000000-0000-4000-8000-000000000825';
    activeManager.reserve(activeId, selection);
    expect(() => activeManager.acquireDownload(activeId, selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const activePaths = activeManager.filePaths(activeId);
    fs.writeFileSync(activePaths.archivePath, 'generated fail-job evidence', { flag: 'wx', mode: 0o600 });
    expect(activeManager.failJob(activeId)).toBe(false);
    expect(activeManager.state().blocked).toBe(true);
    expect(fs.existsSync(activePaths.archivePath)).toBe(true);
  } finally { staging.cleanup(); invalid.cleanup(); active.cleanup(); }
});

test('a disappeared staging ancestor blocks the manager even when root opening fails before ownership', () => {
  const staging = privateStaging('managed-manager-ancestor-disappeared');
  const moved = `${staging.parent}.moved`;
  try {
    const manager = staging.create();
    manager.initialize();
    fs.renameSync(staging.parent, moved);
    expect(() => manager.assertAvailable())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state()).toMatchObject({ blocked: true, code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  } finally {
    if (fs.existsSync(moved)) fs.rmSync(moved, { recursive: true, force: true });
    staging.cleanup();
  }
});

test('TTL cleanup and download admission recheck cached receipt and archive bindings', () => {
  const receiptChanged = privateStaging('managed-cleanup-cached-receipt');
  const ioFailure = privateStaging('managed-cleanup-cached-io', { ttlMs: 500 });
  const downloadReceipt = privateStaging('managed-download-cached-receipt');
  const missingArchive = privateStaging('managed-download-missing-archive');
  try {
    const changedManager = receiptChanged.create();
    changedManager.initialize();
    const changedPair = seedSettledReceipt(changedManager, '00000000-0000-4000-8000-000000000828');
    const alteredReceipt = JSON.parse(fs.readFileSync(changedPair.paths.receiptPath, 'utf8'));
    alteredReceipt.completedAt++;
    fs.writeFileSync(changedPair.paths.receiptPath, JSON.stringify(alteredReceipt), { mode: 0o600 });
    expect(changedManager.cleanupJob('00000000-0000-4000-8000-000000000828')).toBe(false);
    expect(changedManager.state().blocked).toBe(true);
    expect(fs.existsSync(changedPair.paths.archivePath)).toBe(true);
    expect(fs.existsSync(changedPair.paths.receiptPath)).toBe(true);

    let denyReceipt = false;
    const ioFs = Object.create(fs);
    ioFs.lstatSync = (file, ...args) => {
      if (denyReceipt && String(file).endsWith('.receipt.json')) {
        throw Object.assign(new Error('generated receipt I/O fault'), { code: 'EIO' });
      }
      return fs.lstatSync(file, ...args);
    };
    const ioManager = ioFailure.create({ fs: ioFs });
    ioManager.initialize();
    const ioPair = seedSettledReceipt(ioManager, '00000000-0000-4000-8000-000000000829');
    ioFailure.now.value = 1500;
    denyReceipt = true;
    expect(ioManager.cleanupExpired()).toBe(false);
    expect(ioManager.state().blocked).toBe(true);
    expect(fs.existsSync(ioPair.paths.archivePath)).toBe(true);
    expect(fs.existsSync(ioPair.paths.receiptPath)).toBe(true);

    const downloadManager = downloadReceipt.create();
    downloadManager.initialize();
    const downloadPair = seedSettledReceipt(downloadManager, '00000000-0000-4000-8000-000000000830');
    const changedDownloadReceipt = JSON.parse(fs.readFileSync(downloadPair.paths.receiptPath, 'utf8'));
    changedDownloadReceipt.completedAt++;
    fs.writeFileSync(downloadPair.paths.receiptPath, JSON.stringify(changedDownloadReceipt), { mode: 0o600 });
    expect(() => downloadManager.acquireDownload('00000000-0000-4000-8000-000000000830', selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(downloadManager.state().blocked).toBe(true);
    expect(fs.existsSync(downloadPair.paths.archivePath)).toBe(true);

    const missingManager = missingArchive.create();
    missingManager.initialize();
    const missingPair = seedSettledReceipt(missingManager, '00000000-0000-4000-8000-000000000831');
    fs.unlinkSync(missingPair.paths.archivePath);
    expect(() => missingManager.acquireDownload('00000000-0000-4000-8000-000000000831', selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(missingManager.state().blocked).toBe(true);
    expect(fs.existsSync(missingPair.paths.receiptPath)).toBe(true);
  } finally {
    receiptChanged.cleanup(); ioFailure.cleanup(); downloadReceipt.cleanup(); missingArchive.cleanup();
  }
});

test('startup ignores ordinary export leaves but fences receipt-publication temporaries', () => {
  const ordinary = privateStaging('managed-startup-ordinary-legacy');
  const temporary = privateStaging('managed-startup-receipt-temp');
  const jobId = '00000000-0000-4000-8000-000000000826';
  try {
    fs.mkdirSync(ordinary.stagingDir, { mode: 0o700 });
    const legacy = path.join(ordinary.stagingDir, 'backup-export-generated.zip');
    fs.writeFileSync(legacy, 'generated legacy plaintext orphan', { mode: 0o600 });
    expect(ordinary.create().initialize().blocked).toBe(false);
    expect(fs.readFileSync(legacy, 'utf8')).toBe('generated legacy plaintext orphan');

    fs.mkdirSync(temporary.stagingDir, { mode: 0o700 });
    const tempLeaf = `.managed-export-${jobId}.receipt.json.${'a'.repeat(32)}.tmp`;
    const tempPath = path.join(temporary.stagingDir, tempLeaf);
    fs.writeFileSync(tempPath, 'generated incomplete receipt publication', { mode: 0o600 });
    const manager = temporary.create();
    expect(manager.initialize().blocked).toBe(true);
    expect(() => manager.assertAvailable())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(fs.readFileSync(tempPath, 'utf8')).toBe('generated incomplete receipt publication');
  } finally { ordinary.cleanup(); temporary.cleanup(); }
});

test('managed manager fences non-absence path errors, changed root identity and failed restart scans', () => {
  const first = privateStaging('managed-manager-path-error');
  try {
    let denyLeaf = false;
    const inaccessibleFs = Object.create(fs);
    inaccessibleFs.lstatSync = (file, ...args) => {
      if (denyLeaf && String(file).includes('managed-export-')) {
        throw Object.assign(new Error('generated path permission error'), { code: 'EACCES' });
      }
      return fs.lstatSync(file, ...args);
    };
    const manager = createBackupManagedExportStaging({ stagingDir: first.stagingDir, fs: inaccessibleFs });
    manager.initialize();
    denyLeaf = true;
    expect(() => manager.reserve('00000000-0000-4000-8000-000000000810', selection))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
  } finally { first.cleanup(); }

  const second = privateStaging('managed-manager-root-replaced');
  try {
    const manager = second.create();
    manager.initialize();
    const moved = `${second.stagingDir}.old`;
    fs.renameSync(second.stagingDir, moved);
    fs.mkdirSync(second.stagingDir, { mode: 0o700 });
    expect(() => manager.assertAvailable())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
  } finally { second.cleanup(); }

  const third = privateStaging('managed-manager-read-failure');
  try {
    const failingFs = Object.create(fs);
    failingFs.readdirSync = () => { throw Object.assign(new Error('generated staging read failure'), { code: 'EIO' }); };
    const manager = createBackupManagedExportStaging({ stagingDir: third.stagingDir, fs: failingFs });
    expect(manager.initialize().blocked).toBe(true);
  } finally { third.cleanup(); }
});

test('managed job completion refuses unsettled producer scratch and never adopts unknown namespace leaves', () => {
  const staging = privateStaging('managed-producer-unsettled');
  const jobId = '00000000-0000-4000-8000-000000000811';
  try {
    const manager = staging.create();
    manager.initialize();
    const paths = manager.reserve(jobId, selection);
    const bytes = Buffer.from('generated archive bytes');
    fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
    fs.mkdirSync(paths.scratchDir, { mode: 0o700 });
    const archive = { path: paths.archivePath, size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    expect(() => manager.publishCompletion({ jobId, selection, archive, completedAt: 1000 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.scratchDir)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
  } finally { staging.cleanup(); }

  const invalid = privateStaging('managed-invalid-completion-metadata');
  const invalidJobId = '00000000-0000-4000-8000-000000000814';
  try {
    const manager = invalid.create();
    manager.initialize();
    const paths = manager.reserve(invalidJobId, selection);
    fs.writeFileSync(paths.archivePath, 'generated invalid metadata archive', { flag: 'wx', mode: 0o600 });
    expect(() => manager.publishCompletion({ jobId: invalidJobId, selection,
      archive: { path: paths.archivePath, size: -1, sha256: 'a'.repeat(64) }, completedAt: 1000 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
  } finally { invalid.cleanup(); }

  const digestMismatch = privateStaging('managed-invalid-completion-digest');
  const digestJobId = '00000000-0000-4000-8000-000000000832';
  try {
    const manager = digestMismatch.create();
    manager.initialize();
    const paths = manager.reserve(digestJobId, selection);
    const bytes = Buffer.from('generated archive with incorrect producer digest');
    fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
    expect(() => manager.publishCompletion({ jobId: digestJobId, selection,
      archive: { path: paths.archivePath, size: bytes.length, sha256: 'f'.repeat(64) }, completedAt: 1000 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
    bytes.fill(0);
  } finally { digestMismatch.cleanup(); }

  const namespace = privateStaging('managed-unknown-namespace');
  try {
    fs.mkdirSync(namespace.stagingDir, { mode: 0o700 });
    const unknownLeaf = 'managed-export-not-a-uuid.zip';
    fs.writeFileSync(path.join(namespace.stagingDir, unknownLeaf), 'generated unknown evidence', { mode: 0o600 });
    const manager = namespace.create();
    expect(manager.initialize().blocked).toBe(true);
    expect(fs.readFileSync(path.join(namespace.stagingDir, unknownLeaf), 'utf8')).toBe('generated unknown evidence');
  } finally { namespace.cleanup(); }
});

test('managed receipt bytes and filesystem roots reject malformed, oversized, altered, and unsafe evidence', () => {
  const staging = privateStaging('managed-receipt-malformed');
  let root;
  try {
    root = openPrivateStagingRoot(fs, path, staging.stagingDir, true);
    const invalid = { version: 2, jobId: '00000000-0000-4000-8000-000000000809' };
    expect(parseReceipt(Buffer.from(JSON.stringify(invalid)), invalid.jobId, root.identity)).toBeNull();
    const leaf = 'receipt-test.json';
    fs.writeFileSync(path.join(staging.stagingDir, leaf), 'x'.repeat(40), { mode: 0o600 });
    expect(() => readPrivateFileAtRoot(fs, root, leaf, 8))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const alteredFs = Object.create(fs);
    let fstats = 0;
    alteredFs.fstatSync = fd => {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && ++fstats === 2) return { ...stat, mtimeMs: stat.mtimeMs + 1 };
      return stat;
    };
    expect(() => readPrivateFileAtRoot(alteredFs, root, leaf, 128))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const reopened = openPrivateStagingRoot(fs, path, staging.stagingDir, false);
    fs.closeSync(reopened.fd);
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    staging.cleanup();
  }
});

test('create-only receipt readback mismatch is uncertain and leaves the ciphertext fenced', () => {
  const staging = privateStaging('managed-receipt-readback-mismatch');
  const jobId = '00000000-0000-4000-8000-000000000820';
  try {
    const manager = staging.create({ publishCreateOnlyFn(fsImpl, rootFd, leaf, bytes, assertPlacement) {
      const record = JSON.parse(bytes.toString('utf8'));
      const selected = record.selection;
      record.selection = { expectedRevision: selected.expectedRevision, fingerprint: selected.fingerprint,
        keyId: selected.keyId, modelId: selected.modelId, mode: selected.mode };
      const altered = Buffer.from(JSON.stringify(record));
      try { return publishCreateOnly(fsImpl, rootFd, leaf, altered, assertPlacement); }
      finally { altered.fill(0); }
    } });
    manager.initialize();
    const paths = manager.reserve(jobId, selection);
    const bytes = Buffer.from('generated archive with receipt readback mismatch');
    fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
    const archive = { path: paths.archivePath, size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    expect(() => manager.publishCompletion({ jobId, selection, archive, completedAt: 1000 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state().blocked).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
  } finally { staging.cleanup(); }
});

test('create-only completion receipt binds the managed selection, archive identity and private root without reconstructing a job', () => {
  const staging = privateStaging('managed-receipt-valid');
  const jobId = '00000000-0000-4000-8000-000000000801';
  try {
    const manager = staging.create();
    expect(manager.initialize().blocked).toBe(false);
    const { paths, archive } = seedSettledReceipt(manager, jobId);
    const receiptStat = fs.lstatSync(paths.receiptPath);
    const receiptBytes = fs.readFileSync(paths.receiptPath);
    const receipt = JSON.parse(receiptBytes.toString('utf8'));
    expect(path.basename(paths.receiptPath).length).toBeLessThanOrEqual(64);
    expect(receipt).toMatchObject({ version: 1, jobId, selection, completedAt: 1000,
      archive: { sha256: archive.sha256, size: archive.size, uid: process.getuid(), mode: 0o600, nlink: 1 } });
    expect(receipt.root).toMatchObject({ uid: process.getuid(), mode: 0o700 });
    expect(JSON.stringify(receipt)).not.toContain(passphrase.toString('utf8'));
    expect(receiptStat.isFile()).toBe(true);
    expect(receiptStat.isSymbolicLink()).toBe(false);
    expect(receiptStat.uid).toBe(process.getuid());
    expect(receiptStat.mode & 0o777).toBe(0o600);
    expect(receiptStat.nlink).toBe(1);
    expect(fs.existsSync(paths.tmpPath)).toBe(false);
    expect(fs.existsSync(paths.scratchDir)).toBe(false);

    expect(manager.cleanupExpired()).toBe(true);
    expect(manager.acquireDownload(jobId, selection)).toBe(true);
    expect(manager.acquireDownload(jobId, selection)).toBe(true);
    expect(manager.cleanupExpired()).toBe(true);
    expect(manager.cleanupJob(jobId)).toBe(false);
    manager.releaseDownload(jobId);
    expect(manager.state().downloadHolds).toBe(1);
    manager.releaseDownload(jobId);
    expect(manager.state().downloadHolds).toBe(0);
    expect(manager.releaseDownload(jobId)).toBe(true);

    const restartedManager = staging.create();
    const restarted = restartedManager.initialize();
    expect(restarted).toMatchObject({ blocked: false, settledJobs: 1, activeJobs: 0 });
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
    expect(restartedManager.cleanupJob(jobId)).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
    receiptBytes.fill(0);
  } finally { staging.cleanup(); }
});

test('expired verified orphan cleanup durably removes archive before receipt', () => {
  const staging = privateStaging('managed-receipt-ttl', { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000802';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId);
    const originalUnlink = fs.unlinkSync.bind(fs);
    const removed = [];
    jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      removed.push(path.basename(String(file)));
      return originalUnlink(file);
    });
    staging.now.value = 1500;
    const restarted = staging.create().initialize();
    expect(restarted).toMatchObject({ blocked: false, settledJobs: 0 });
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
    expect(removed.indexOf(path.basename(paths.archivePath))).toBeGreaterThanOrEqual(0);
    expect(removed.indexOf(path.basename(paths.archivePath))).toBeLessThan(removed.indexOf(path.basename(paths.receiptPath)));
  } finally { staging.cleanup(); }
});

test('durable C09 source fences prevent managed TTL cleanup during initialize and explicit cleanup', () => {
  const staging = privateStaging('managed-c09-source-fence', { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000845';
  const preserved = new Set([jobId]);
  try {
    const create = () => createBackupManagedExportStaging({ stagingDir: staging.stagingDir,
      nowFn: () => staging.now.value, ttlMs: 500, isSourcePreserved: id => preserved.has(id) });
    const initial = create();
    initial.initialize();
    const { paths } = seedSettledReceipt(initial, jobId);
    staging.now.value = 1500;

    const restarted = create();
    expect(restarted.initialize()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
    expect(restarted.cleanupJob(jobId)).toBe(false);
    expect(restarted.cleanupExpired()).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(true);

    preserved.delete(jobId);
    expect(restarted.cleanupJob(jobId)).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
  } finally { staging.cleanup(); }
});

test('public TTL cleanup removes an expired settled pair successfully', () => {
  const staging = privateStaging('managed-receipt-public-ttl', { ttlMs: 500 });
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, '00000000-0000-4000-8000-000000000833');
    staging.now.value = 1500;
    expect(manager.cleanupExpired()).toBe(true);
    expect(manager.state().settledJobs).toBe(0);
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
  } finally { staging.cleanup(); }
});

test('a valid receipt plus positively confirmed archive absence completes interrupted cleanup', () => {
  const staging = privateStaging('managed-receipt-positive-absence');
  const jobId = '00000000-0000-4000-8000-000000000817';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId);
    fs.unlinkSync(paths.archivePath);
    const restarted = staging.create().initialize();
    expect(restarted).toMatchObject({ blocked: false, settledJobs: 0 });
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(false);
  } finally { staging.cleanup(); }
});

test('a same-size replaced archive with a different digest is not trusted from its receipt', () => {
  const staging = privateStaging('managed-receipt-hash-mismatch');
  const jobId = '00000000-0000-4000-8000-000000000815';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths, archive } = seedSettledReceipt(manager, jobId, Buffer.from('original generated zip bytes'));
    const fd = fs.openSync(paths.archivePath, 'r+');
    try {
      const replacement = Buffer.alloc(archive.size, 0x5a);
      fs.writeSync(fd, replacement, 0, replacement.length, 0);
      fs.fsyncSync(fd);
      replacement.fill(0);
    } finally { fs.closeSync(fd); }
    const restarted = staging.create().initialize();
    expect(restarted.blocked).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
  } finally { staging.cleanup(); }
});

test.each(['missing receipt', 'corrupt receipt', 'mismatched archive identity', 'unexpected temp and scratch',
  'unsafe receipt link'])('unverified managed evidence is fenced and preserved across restarts: %s', kind => {
  const staging = privateStaging(`managed-evidence-${kind.replaceAll(' ', '-')}`);
  const jobId = '00000000-0000-4000-8000-000000000803';
  const sentinel = Buffer.from('generated private evidence canary');
  try {
    const initialManager = staging.create();
    const initial = initialManager.initialize();
    const paths = managedExportJobFilePaths(staging.stagingDir, jobId);
    const expectedFiles = new Map();
    let foreignTarget, seededArchiveSize;
    if (kind === 'missing receipt') {
      fs.writeFileSync(paths.archivePath, sentinel, { mode: 0o600 });
      expectedFiles.set(paths.archivePath, sentinel);
    } else if (kind === 'corrupt receipt') {
      fs.writeFileSync(paths.archivePath, sentinel, { mode: 0o600 });
      fs.writeFileSync(paths.receiptPath, 'generated-corrupt-receipt', { mode: 0o600 });
      expectedFiles.set(paths.archivePath, sentinel);
      expectedFiles.set(paths.receiptPath, Buffer.from('generated-corrupt-receipt'));
    } else if (kind === 'mismatched archive identity') {
      const { archive } = seedSettledReceipt(initialManager, jobId, sentinel);
      seededArchiveSize = archive.size;
      const replacement = `${paths.archivePath}.replacement`;
      fs.writeFileSync(replacement, sentinel, { flag: 'wx', mode: 0o600 });
      fs.unlinkSync(paths.archivePath);
      fs.renameSync(replacement, paths.archivePath);
      expectedFiles.set(paths.archivePath, sentinel);
    } else if (kind === 'unexpected temp and scratch') {
      fs.writeFileSync(paths.tmpPath, sentinel, { mode: 0o600 });
      expectedFiles.set(paths.tmpPath, sentinel);
      fs.mkdirSync(paths.scratchDir, { mode: 0o700 });
      fs.writeFileSync(path.join(paths.scratchDir, 'generated-source'), sentinel, { mode: 0o600 });
      expectedFiles.set(path.join(paths.scratchDir, 'generated-source'), sentinel);
    } else {
      foreignTarget = path.join(staging.parent, 'foreign-receipt-target');
      fs.writeFileSync(foreignTarget, sentinel, { mode: 0o600 });
      fs.symlinkSync(foreignTarget, paths.receiptPath);
      expectedFiles.set(foreignTarget, sentinel);
    }
    const restarted = staging.create().initialize();
    expect(restarted.blocked).toBe(true);
    const repeated = staging.create().initialize();
    expect(repeated.blocked).toBe(true);
    for (const [file, bytes] of expectedFiles) expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.existsSync(paths.archivePath)).toBe(['missing receipt', 'corrupt receipt',
      'mismatched archive identity'].includes(kind));
    expect(fs.existsSync(paths.tmpPath)).toBe(kind === 'unexpected temp and scratch');
    expect(fs.existsSync(paths.scratchDir)).toBe(kind === 'unexpected temp and scratch');
    expect(fs.existsSync(paths.receiptPath)).toBe(['corrupt receipt', 'mismatched archive identity',
      'unsafe receipt link'].includes(kind));
    expect(Boolean(foreignTarget && fs.lstatSync(paths.receiptPath).isSymbolicLink())).toBe(kind === 'unsafe receipt link');
    expect(seededArchiveSize).toBe(kind === 'mismatched archive identity' ? sentinel.length : undefined);
    expect(initial.blocked).toBe(false);
  } finally { staging.cleanup(); }
});

test.each(['before', 'after'])('completion receipt publication %s failure preserves ciphertext and fences later managed work without a false key-accounting error', async mode => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  let publishCalls = 0;
  const factory = options => createBackupManagedExportStaging({ ...options, publishCreateOnlyFn(...args) {
    publishCalls++;
    if (mode === 'before') throw new Error('generated receipt publication fault');
    publishCreateOnly(...args);
    throw new Error('generated post-publication fault');
  } });
  const dispatch = createExportDispatchQueue();
  const { client, router, deps } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    managedExportStagingFactory: factory, setImmediateFn: dispatch.setImmediateFn,
    createBackupArchiveToFile });
  const accepted = await exportRequest(client);
  expect(accepted.status).toBe(202);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job).toMatchObject({ status: 'failed', preserveArtifactEvidence: true,
    error: { code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' } });
  expect(job.error.code).not.toBe('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(fs.existsSync(job.path)).toBe(true);
  expect(publishCalls).toBe(1);
  expect(router.managedExportStaging.state().blocked).toBe(true);
  expect(deps.logger.error.mock.calls.map(call => call[0])).toContain(
    '[backup/export/jobs] Managed backup completion is uncertain; retaining encrypted archive evidence.');
  const calls = keys.state.calls.withExportMaterial.length;
  const refused = await exportRequest(client);
  expect(refused.status).toBe(503);
  expect(refused.body.code).toBe('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  expect(keys.state.calls.selectExport).toHaveLength(1);
  expect(keys.state.calls.withExportMaterial).toHaveLength(calls);
  expect(router.backupExportJobs.size).toBe(1);
}, 15000);

test('unexpected managed tmp and scratch survive repeated router restarts and no provider is consulted', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const stagingDir = path.join(fixtures.testDir, 'managed-export-restart-fence');
  const overrides = { backupKeys: keys.service, env: { BACKUP_EXPORT_STAGING_DIR: stagingDir } };
  const first = mountOwnerBackup(fixtures, overrides);
  const jobId = '00000000-0000-4000-8000-000000000806';
  const paths = first.router.managedExportStaging.filePaths(jobId);
  const tmpBytes = Buffer.from('generated interrupted ciphertext temp');
  const scratchBytes = Buffer.from('generated interrupted scratch canary');
  fixtures.fs.writeFileSync(paths.tmpPath, tmpBytes, { flag: 'wx', mode: 0o600 });
  fixtures.fs.mkdirSync(paths.scratchDir, { mode: 0o700 });
  fixtures.fs.writeFileSync(path.join(paths.scratchDir, 'generated-source'), scratchBytes, { flag: 'wx', mode: 0o600 });

  const second = mountOwnerBackup(fixtures, overrides);
  expect(second.router.managedExportStaging.state().blocked).toBe(true);
  const rejected = await exportRequest(second.client);
  expect(rejected.status).toBe(503);
  expect(rejected.body.code).toBe('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(keys.state.calls.withExportMaterial).toHaveLength(0);

  const third = mountOwnerBackup(fixtures, overrides);
  expect(third.router.managedExportStaging.state().blocked).toBe(true);
  expect(fixtures.fs.readFileSync(paths.tmpPath)).toEqual(tmpBytes);
  expect(fixtures.fs.readFileSync(path.join(paths.scratchDir, 'generated-source'))).toEqual(scratchBytes);
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(keys.state.calls.withExportMaterial).toHaveLength(0);
});
