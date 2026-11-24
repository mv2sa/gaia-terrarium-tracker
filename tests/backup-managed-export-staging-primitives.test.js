'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const { createBackupManagedExportStaging, managedExportJobFilePaths, openPrivateStagingRoot, assertRootPlacement,
  readPrivateFileAtRoot, inspectPrivateFileAtRoot, parseReceipt } = require('../lib/backup-managed-export-staging');
const { selectionFor } = require('./helpers/backup-managed-owner-test-harness');

const passphrase = Buffer.from('A'.repeat(43), 'utf8');
const selection = selectionFor(passphrase);


function seedSettledReceipt(manager, jobId, bytes = Buffer.from('generated encrypted archive bytes')) {
  const paths = manager.reserve(jobId, selection);
  fs.writeFileSync(paths.archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const archive = { path: paths.archivePath, size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  manager.publishCompletion({ jobId, selection, archive, completedAt: 1000 });
  return { paths, archive };
}

function privateStaging(label, options = {}) {
  const parent = createPrivateFixtureScratch(`${label}-`);
  const stagingDir = path.join(parent, 'backup-export-staging');
  const now = { value: options.now || 1000 };
  const create = extra => createBackupManagedExportStaging({ stagingDir, nowFn: () => now.value,
    ttlMs: options.ttlMs ?? 90_000, ...extra });
  return { parent, stagingDir, now, create,
    cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
}

test('root and private-file verification primitives accept owned files and fail closed on missing, oversized, changed, and unreadable entries', () => {
  const staging = privateStaging('managed-file-primitives');
  let root;
  try {
    root = openPrivateStagingRoot(fs, path, staging.stagingDir, true);
    expect(assertRootPlacement(fs, root)).toBeUndefined();
    const leaf = 'generated-private-receipt.json';
    const bytes = Buffer.from('{"version":1,"fixture":"private"}', 'utf8');
    fs.writeFileSync(path.join(staging.stagingDir, leaf), bytes, { flag: 'wx', mode: 0o600 });
    const loaded = readPrivateFileAtRoot(fs, root, leaf, 1024);
    expect(loaded.bytes).toEqual(bytes);
    expect(loaded.identity.uid).toBe(process.getuid());
    expect(inspectPrivateFileAtRoot(fs, root, leaf).sha256)
      .toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    loaded.bytes.fill(0);
    expect(() => readPrivateFileAtRoot(fs, root, leaf, 1))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => readPrivateFileAtRoot(fs, root, 'missing-private-file', 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(parseReceipt(Buffer.from('not-json'), '00000000-0000-4000-8000-000000000801', root.identity)).toBeNull();
    expect(() => openPrivateStagingRoot({}, path, staging.stagingDir, false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => openPrivateStagingRoot(fs, path, '/does-not-exist/c07-owner-stage', false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => openPrivateStagingRoot(fs, path, '/', false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    const unsafeExactRoot = path.join(staging.parent, 'unsafe-exact-root');
    fs.mkdirSync(unsafeExactRoot, { mode: 0o700 });
    fs.chmodSync(unsafeExactRoot, 0o711);
    expect(() => openPrivateStagingRoot(fs, path, unsafeExactRoot, false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => assertRootPlacement(fs, { ...root, identity: { ...root.identity, ino: root.identity.ino + 1 } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));

    const shortReadFs = Object.create(fs);
    shortReadFs.readSync = () => 0;
    expect(() => readPrivateFileAtRoot(shortReadFs, root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => inspectPrivateFileAtRoot(shortReadFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const badPathFs = Object.create(fs);
    badPathFs.lstatSync = (file, ...args) => {
      if (String(file).endsWith(`/${leaf}`)) throw Object.assign(new Error('generated EACCES'), { code: 'EACCES' });
      return fs.lstatSync(file, ...args);
    };
    expect(() => readPrivateFileAtRoot(badPathFs, root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const badInspectPathFs = Object.create(fs);
    badInspectPathFs.openSync = (file, ...args) => {
      if (String(file).endsWith(`/${leaf}`)) throw Object.assign(new Error('generated EACCES'), { code: 'EACCES' });
      return fs.openSync(file, ...args);
    };
    expect(() => inspectPrivateFileAtRoot(badInspectPathFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const changedPathFs = Object.create(fs);
    changedPathFs.lstatSync = (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (String(file).endsWith(`/${leaf}`)) return { ...stat, ino: stat.ino + 1 };
      return stat;
    };
    expect(() => readPrivateFileAtRoot(changedPathFs, root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => inspectPrivateFileAtRoot(changedPathFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const closeFaultFs = Object.create(fs);
    closeFaultFs.closeSync = fd => { fs.closeSync(fd); throw new Error('generated close fault'); };
    expect(() => readPrivateFileAtRoot(closeFaultFs, root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => inspectPrivateFileAtRoot(closeFaultFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    staging.cleanup();
  }
});

test('root traversal creates only owned leaves, handles the exclusive-create race, and rejects unsafe primitives', () => {
  const staging = privateStaging('managed-root-race');
  let root;
  try {
    const parent = path.join(staging.parent, 'existing-parent');
    fs.mkdirSync(parent, { mode: 0o700 });
    let injected = false;
    const raceFs = Object.create(fs);
    raceFs.mkdirSync = (directory, options) => {
      if (!injected && String(directory).endsWith('/created-child')) {
        injected = true;
        fs.mkdirSync(directory, options);
        throw Object.assign(new Error('generated mkdir race'), { code: 'EEXIST' });
      }
      return fs.mkdirSync(directory, options);
    };
    const raced = openPrivateStagingRoot(raceFs, path, path.join(parent, 'created-child', 'stage'), true);
    expect(injected).toBe(true);
    expect(raced.identity.mode).toBe(0o700);
    fs.closeSync(raced.fd);

    const badRealpathFs = Object.create(fs);
    badRealpathFs.realpathSync = () => '/generated-wrong-root';
    expect(() => openPrivateStagingRoot(badRealpathFs, path, staging.stagingDir, true))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    const closeFaultFs = Object.create(fs);
    const close = fs.closeSync.bind(fs);
    closeFaultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      close(fd);
      if (currentPath === path.resolve(staging.stagingDir)) throw new Error('generated close fault');
    };
    const closeFaultManager = createBackupManagedExportStaging({ stagingDir: staging.stagingDir, fs: closeFaultFs });
    expect(() => closeFaultManager.initialize()).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => openPrivateStagingRoot(fs, path, '/', false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => openPrivateStagingRoot(fs, path, path.join(staging.parent, 'missing-parent', 'stage'), false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    staging.cleanup();
  }
});

test('failed ancestor and file descriptor closes never retry a reused descriptor', () => {
  const staging = privateStaging('managed-close-reuse');
  const sentinelBytes = Buffer.from('descriptor-reuse-sentinel');
  const ancestorSentinel = path.join(staging.parent, 'ancestor-descriptor-sentinel');
  const fileSentinel = path.join(staging.parent, 'file-descriptor-sentinel');
  const inspectSentinel = path.join(staging.parent, 'inspect-descriptor-sentinel');
  let root;
  try {
    const created = openPrivateStagingRoot(fs, path, staging.stagingDir, true);
    fs.closeSync(created.fd);
    let ancestorFd;
    let ancestorReused = false;
    const ancestorFs = Object.create(fs);
    ancestorFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (currentPath === path.resolve(staging.parent)) {
        ancestorFd = fs.openSync(ancestorSentinel, 'wx', 0o600);
        ancestorReused = ancestorFd === fd;
        throw new Error('generated ancestor close uncertainty');
      }
    };
    expect(() => openPrivateStagingRoot(ancestorFs, path, staging.stagingDir, false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(ancestorReused).toBe(true);
    fs.writeSync(ancestorFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(ancestorFd);
    fs.closeSync(ancestorFd);
    expect(fs.readFileSync(ancestorSentinel)).toEqual(sentinelBytes);

    root = openPrivateStagingRoot(fs, path, staging.stagingDir, false);
    const leaf = 'receipt-close-sentinel';
    fs.writeFileSync(path.join(staging.stagingDir, leaf), 'generated receipt bytes', { mode: 0o600 });
    const makeCloseFaultFs = (targetLeaf, sentinelPath, state) => {
      const wrapped = Object.create(fs);
      wrapped.closeSync = fd => {
        const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
        fs.closeSync(fd);
        if (currentPath === path.join(staging.stagingDir, targetLeaf)) {
          state.fd = fs.openSync(sentinelPath, 'wx', 0o600);
          state.reused = state.fd === fd;
          throw new Error('generated file close uncertainty');
        }
      };
      return wrapped;
    };
    const readState = { fd: undefined, reused: false };
    expect(() => readPrivateFileAtRoot(makeCloseFaultFs(leaf, fileSentinel, readState), root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(readState.reused).toBe(true);
    fs.writeSync(readState.fd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(readState.fd);
    fs.closeSync(readState.fd);
    expect(fs.readFileSync(fileSentinel)).toEqual(sentinelBytes);

    const inspectState = { fd: undefined, reused: false };
    expect(() => inspectPrivateFileAtRoot(makeCloseFaultFs(leaf, inspectSentinel, inspectState), root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(inspectState.reused).toBe(true);
    fs.writeSync(inspectState.fd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(inspectState.fd);
    fs.closeSync(inspectState.fd);
    expect(fs.readFileSync(inspectSentinel)).toEqual(sentinelBytes);
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    sentinelBytes.fill(0);
    staging.cleanup();
  }
});

test('managed path identities, exact-root admission, and directory creation faults fail closed', () => {
  const staging = privateStaging('managed-path-validation');
  try {
    expect(() => createBackupManagedExportStaging())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => managedExportJobFilePaths(staging.stagingDir, 'not-a-uuid'))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    const autoManager = staging.create();
    expect(autoManager.assertAvailable()).toBe(true);
    expect(autoManager.state().initialized).toBe(true);
    const root = openPrivateStagingRoot(fs, path, staging.parent, false);
    expect(root.identity.mode).toBe(0o700);
    fs.closeSync(root.fd);

    const mkdirFailureFs = Object.create(fs);
    mkdirFailureFs.mkdirSync = () => { throw Object.assign(new Error('generated mkdir denial'), { code: 'EACCES' }); };
    expect(() => openPrivateStagingRoot(mkdirFailureFs, path,
      path.join(staging.parent, 'denied-child', 'stage'), true))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(fs.existsSync(path.join(staging.parent, 'denied-child'))).toBe(false);

    const target = staging.stagingDir;
    const pathImpl = Object.create(path);
    pathImpl.join = (...parts) => {
      const joined = path.join(...parts);
      return joined === target ? `${joined}.mismatch` : joined;
    };
    const mismatchedRealpathFs = Object.create(fs);
    mismatchedRealpathFs.realpathSync = (file, ...args) => {
      const real = fs.realpathSync(file, ...args);
      return real === target ? `${real}.mismatch` : real;
    };
    expect(() => openPrivateStagingRoot(mismatchedRealpathFs, pathImpl, target, true))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    const rootOwnerSpy = jest.spyOn(process, 'getuid').mockReturnValue(fs.statSync('/').uid);
    try {
      expect(() => openPrivateStagingRoot(fs, path, '/', false))
        .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    } finally { rootOwnerSpy.mockRestore(); }
  } finally { staging.cleanup(); }
});

test('private-file stat and retry-close faults preserve uncertainty without touching a reused descriptor', () => {
  const staging = privateStaging('managed-file-stat-close-faults');
  const leaf = 'receipt-stat-check';
  const sentinelBytes = Buffer.from('descriptor-reuse-sentinel');
  const readSentinel = path.join(staging.parent, 'read-close-sentinel');
  const inspectSentinel = path.join(staging.parent, 'inspect-close-sentinel');
  let root, readSentinelFd, inspectSentinelFd;
  try {
    root = openPrivateStagingRoot(fs, path, staging.stagingDir, true);
    fs.writeFileSync(path.join(staging.stagingDir, leaf), 'generated private bytes', { mode: 0o600 });
    const invalidModeFs = Object.create(fs);
    invalidModeFs.fstatSync = fd => {
      const stat = fs.fstatSync(fd);
      if (fs.realpathSync(`/proc/self/fd/${fd}`) !== path.join(staging.stagingDir, leaf)) return stat;
      const invalid = Object.create(stat);
      invalid.mode = stat.mode | 0o004;
      return invalid;
    };
    expect(() => readPrivateFileAtRoot(invalidModeFs, root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(() => inspectPrivateFileAtRoot(invalidModeFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));

    const changedPathFs = Object.create(fs);
    changedPathFs.lstatSync = (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (!String(file).endsWith(`/${leaf}`)) return stat;
      const changed = Object.create(stat);
      changed.ino = stat.ino + 1;
      return changed;
    };
    expect(() => inspectPrivateFileAtRoot(changedPathFs, root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));

    const closeAfterReadFailure = (sentinel, capture) => {
      const wrapped = Object.create(fs);
      wrapped.readSync = () => 0;
      wrapped.closeSync = fd => {
        fs.closeSync(fd);
        capture.fd = fs.openSync(sentinel, 'wx', 0o600);
        capture.reused = capture.fd === fd;
        throw new Error('generated close failed after read failure');
      };
      return wrapped;
    };
    const readState = { reused: false };
    expect(() => readPrivateFileAtRoot(closeAfterReadFailure(readSentinel, readState), root, leaf, 1024))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    readSentinelFd = readState.fd;
    expect(readState.reused).toBe(true);
    fs.writeSync(readSentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(readSentinelFd);
    fs.closeSync(readSentinelFd); readSentinelFd = undefined;
    expect(fs.readFileSync(readSentinel)).toEqual(sentinelBytes);

    const inspectState = { reused: false };
    expect(() => inspectPrivateFileAtRoot(closeAfterReadFailure(inspectSentinel, inspectState), root, leaf))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    inspectSentinelFd = inspectState.fd;
    expect(inspectState.reused).toBe(true);
    fs.writeSync(inspectSentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(inspectSentinelFd);
    fs.closeSync(inspectSentinelFd); inspectSentinelFd = undefined;
    expect(fs.readFileSync(inspectSentinel)).toEqual(sentinelBytes);
  } finally {
    if (readSentinelFd !== undefined) fs.closeSync(readSentinelFd);
    if (inspectSentinelFd !== undefined) fs.closeSync(inspectSentinelFd);
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    sentinelBytes.fill(0);
    staging.cleanup();
  }
});

test('manager fences a root descriptor close failure instead of reporting availability', () => {
  const staging = privateStaging('managed-root-close-fault');
  let inject = false;
  try {
    const closeFaultFs = Object.create(fs);
    closeFaultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (inject && currentPath === path.resolve(staging.stagingDir)) throw new Error('generated root close fault');
    };
    const manager = createBackupManagedExportStaging({ stagingDir: staging.stagingDir, fs: closeFaultFs });
    expect(manager.initialize().blocked).toBe(false);
    inject = true;
    expect(() => manager.assertAvailable())
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }));
    expect(manager.state()).toMatchObject({ blocked: true, code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  } finally { staging.cleanup(); }
});

test('root traversal close uncertainty never retries descriptors after their numbers are reused', () => {
  const staging = privateStaging('managed-root-close-reuse');
  const bytes = Buffer.from('descriptor-reuse-sentinel');
  const parentSentinel = path.join(staging.parent, 'parent-close-sentinel');
  const rootSentinel = path.join(staging.parent, 'root-close-sentinel');
  fs.mkdirSync(staging.stagingDir, { mode: 0o700 });
  const parentPath = fs.realpathSync(staging.parent);
  const rootPath = fs.realpathSync(staging.stagingDir);
  let parentFd, rootFd;
  try {
    let parentFaulted = false, rootFaulted = false;
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (!parentFaulted && currentPath === parentPath) {
        parentFd = fs.openSync(parentSentinel, 'wx', 0o600);
        parentFaulted = true;
        throw new Error('generated ancestor close fault');
      }
      if (parentFaulted && !rootFaulted && currentPath === rootPath) {
        rootFd = fs.openSync(rootSentinel, 'wx', 0o600);
        rootFaulted = true;
        throw new Error('generated final descriptor close fault');
      }
    };
    expect(() => openPrivateStagingRoot(faultFs, path, staging.stagingDir, false))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(parentFaulted).toBe(true);
    expect(rootFaulted).toBe(true);
    expect(parentFd).not.toBeUndefined();
    expect(rootFd).not.toBeUndefined();
    fs.writeSync(parentFd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(parentFd);
    fs.closeSync(parentFd); parentFd = undefined;
    fs.writeSync(rootFd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(rootFd);
    fs.closeSync(rootFd); rootFd = undefined;
    expect(fs.readFileSync(parentSentinel)).toEqual(bytes);
    expect(fs.readFileSync(rootSentinel)).toEqual(bytes);
  } finally {
    if (parentFd !== undefined) fs.closeSync(parentFd);
    if (rootFd !== undefined) fs.closeSync(rootFd);
    bytes.fill(0);
    staging.cleanup();
  }
});

test.each(['receipt identity changed', 'receipt content changed', 'archive disappeared'])('interrupted TTL cleanup fences ownership races: %s', mode => {
  const staging = privateStaging(`managed-cleanup-race-${mode.replaceAll(' ', '-')}`, { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000816';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId, Buffer.from('generated archive for cleanup race'));
    const receiptBytes = fs.readFileSync(paths.receiptPath);
    const savedReceiptPath = `${paths.receiptPath}.saved`;
    const nativeLstat = fs.lstatSync.bind(fs);
    const nativeUnlink = fs.unlinkSync.bind(fs);
    const nativeRead = fs.readSync.bind(fs);
    const faultFs = Object.create(fs);
    let archiveLstats = 0;
    let receiptReads = 0;
    let injected = false;
    function replaceReceipt() {
      if (mode === 'receipt identity changed') {
        fs.renameSync(paths.receiptPath, savedReceiptPath);
        fs.writeFileSync(paths.receiptPath, receiptBytes, { flag: 'wx', mode: 0o600 });
      } else if (mode === 'receipt content changed') {
        const fd = fs.openSync(paths.receiptPath, 'r+');
        const changed = Buffer.alloc(receiptBytes.length, 0x78);
        try { fs.writeSync(fd, changed, 0, changed.length, 0); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); changed.fill(0); }
      }
      injected = true;
    }
    faultFs.lstatSync = (file, ...args) => {
      const value = String(file);
      if (mode === 'archive disappeared' && value.endsWith(`/${path.basename(paths.archivePath)}`)) {
        archiveLstats++;
        if (archiveLstats === 5) {
          nativeUnlink(file);
          injected = true;
          return fs.lstatSync(file, ...args);
        }
      }
      return nativeLstat(file, ...args);
    };
    faultFs.readSync = (fd, ...args) => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      if (currentPath === paths.receiptPath) {
        receiptReads++;
        if (receiptReads === 2 && mode !== 'archive disappeared') replaceReceipt();
      }
      return nativeRead(fd, ...args);
    };
    staging.now.value = 1500;
    const restarted = staging.create({ fs: faultFs }).initialize();
    expect(restarted.blocked).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(mode !== 'archive disappeared');
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
    expect(fs.existsSync(savedReceiptPath)).toBe(mode === 'receipt identity changed');
    expect(injected).toBe(true);
    const currentReceipt = fs.readFileSync(paths.receiptPath);
    expect(crypto.createHash('sha256').update(currentReceipt).digest('hex') ===
      crypto.createHash('sha256').update(receiptBytes).digest('hex')).toBe(mode !== 'receipt content changed');
    currentReceipt.fill(0);
    receiptBytes.fill(0);
  } finally { staging.cleanup(); }
});

test.each(['receipt missing after archive delete', 'receipt identity changed after archive delete',
  'receipt content changed after archive delete', 'receipt replaced after receipt delete'])
('interrupted cleanup distinguishes missing receipts from changed evidence: %s', mode => {
  const staging = privateStaging(`managed-cleanup-terminal-race-${mode.replaceAll(' ', '-')}`, { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000821';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId, Buffer.from('generated terminal cleanup race archive'));
    const receiptBytes = fs.readFileSync(paths.receiptPath);
    const savedReceiptPath = `${paths.receiptPath}.saved`;
    const nativeUnlink = fs.unlinkSync.bind(fs);
    const faultFs = Object.create(fs);
    let injected = false;
    faultFs.unlinkSync = file => {
      const currentPath = String(file);
      if (currentPath.endsWith(`/${path.basename(paths.archivePath)}`)) {
        nativeUnlink(file);
        injected = true;
        if (mode === 'receipt missing after archive delete') nativeUnlink(paths.receiptPath);
        if (mode === 'receipt identity changed after archive delete') {
          fs.renameSync(paths.receiptPath, savedReceiptPath);
          fs.writeFileSync(paths.receiptPath, receiptBytes, { flag: 'wx', mode: 0o600 });
        }
        if (mode === 'receipt content changed after archive delete') {
          const fd = fs.openSync(paths.receiptPath, 'r+');
          const changed = Buffer.alloc(receiptBytes.length, 0x78);
          try { fs.writeSync(fd, changed, 0, changed.length, 0); fs.fsyncSync(fd); }
          finally { fs.closeSync(fd); changed.fill(0); }
        }
        return;
      }
      nativeUnlink(file);
      if (mode === 'receipt replaced after receipt delete' && currentPath.endsWith(`/${path.basename(paths.receiptPath)}`)) {
        fs.writeFileSync(paths.receiptPath, receiptBytes, { flag: 'wx', mode: 0o600 });
      }
    };
    staging.now.value = 1500;
    const restarted = staging.create({ fs: faultFs }).initialize();
    expect(injected).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(false);
    expect(fs.existsSync(paths.receiptPath)).toBe(mode !== 'receipt missing after archive delete');
    expect(fs.existsSync(savedReceiptPath)).toBe(mode === 'receipt identity changed after archive delete');
    expect(restarted.blocked).toBe(mode !== 'receipt missing after archive delete');
    const currentReceipt = fs.existsSync(paths.receiptPath) ? fs.readFileSync(paths.receiptPath) : null;
    const currentReceiptDigest = currentReceipt
      ? crypto.createHash('sha256').update(currentReceipt).digest('hex') : null;
    const originalReceiptDigest = crypto.createHash('sha256').update(receiptBytes).digest('hex');
    const changedReceipt = Buffer.alloc(receiptBytes.length, 0x78);
    const changedReceiptDigest = crypto.createHash('sha256').update(changedReceipt).digest('hex');
    expect(currentReceiptDigest).toBe(mode === 'receipt missing after archive delete' ? null
      : mode === 'receipt content changed after archive delete' ? changedReceiptDigest : originalReceiptDigest);
    currentReceipt?.fill(0);
    changedReceipt.fill(0);
    receiptBytes.fill(0);
  } finally { staging.cleanup(); }
});

test('cleanup rechecks the archive hash and identity immediately before unlink', () => {
  const staging = privateStaging('managed-cleanup-archive-binding', { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000822';
  const original = Buffer.from('generated original archive binding');
  const replacement = Buffer.from('generated replacement archive binding');
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId, original);
    const savedArchive = `${paths.archivePath}.saved`;
    const nativeLstat = fs.lstatSync.bind(fs);
    const faultFs = Object.create(fs);
    let archiveLstats = 0;
    let injected = false;
    faultFs.lstatSync = (file, ...args) => {
      const stat = nativeLstat(file, ...args);
      if (!injected && String(file).endsWith(`/${path.basename(paths.archivePath)}`) && ++archiveLstats === 5) {
        fs.renameSync(paths.archivePath, savedArchive);
        fs.writeFileSync(paths.archivePath, replacement, { flag: 'wx', mode: 0o600 });
        injected = true;
      }
      return stat;
    };
    staging.now.value = 1500;
    const restarted = staging.create({ fs: faultFs }).initialize();
    expect(restarted.blocked).toBe(true);
    expect(injected).toBe(true);
    expect(fs.readFileSync(savedArchive)).toEqual(original);
    expect(fs.readFileSync(paths.archivePath)).toEqual(replacement);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
  } finally { staging.cleanup(); original.fill(0); replacement.fill(0); }
});

test('a stable but altered receipt fails its immediate pre-delete binding check', () => {
  const staging = privateStaging('managed-cleanup-receipt-binding', { ttlMs: 500 });
  const jobId = '00000000-0000-4000-8000-000000000827';
  try {
    const manager = staging.create();
    manager.initialize();
    const { paths } = seedSettledReceipt(manager, jobId, Buffer.from('generated archive with receipt race'));
    const faultFs = Object.create(fs);
    const nativeLstat = fs.lstatSync.bind(fs);
    let archiveLstats = 0, injected = false;
    faultFs.lstatSync = (file, ...args) => {
      const stat = nativeLstat(file, ...args);
      if (!injected && String(file).endsWith(`/${path.basename(paths.archivePath)}`) && ++archiveLstats === 5) {
        const receipt = JSON.parse(fs.readFileSync(paths.receiptPath, 'utf8'));
        receipt.completedAt++;
        fs.writeFileSync(paths.receiptPath, JSON.stringify(receipt), { mode: 0o600 });
        injected = true;
      }
      return stat;
    };
    staging.now.value = 1500;
    const restarted = staging.create({ fs: faultFs }).initialize();
    expect(injected).toBe(true);
    expect(restarted.blocked).toBe(true);
    expect(fs.existsSync(paths.archivePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(paths.receiptPath, 'utf8')).completedAt).toBe(1001);
  } finally { staging.cleanup(); }
});
