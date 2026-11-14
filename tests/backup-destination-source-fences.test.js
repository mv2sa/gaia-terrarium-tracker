'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openPrivateStagingRoot, RECEIPT_LIMIT } = require('../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { sourceFamilyLeaves, inspectSourceFamily, inspectBoundSourceFile, cleanupPlainSourceFamily,
  sourceReleaseFamilyKey, verifyBoundPrivateReceipt } = require('../lib/backup-destination-source-fences');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture } =
  require('./helpers/backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000951';
const OTHER_JOB_ID = '00000000-0000-4000-8000-000000000952';

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const stagingDir = createPrivateDirectory(root, 'staging');
  return { root, stagingDir };
}

function sourceIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

test('source family naming and inspection accept only exact plain/managed job families', () => {
  const roots = prepareRoots('source-fence-names');
  let safeToRemove = false;
  try {
    expect(sourceFamilyLeaves(roots.stagingDir, null)).toBeNull();
    expect(sourceFamilyLeaves(roots.stagingDir, { sourceJobId: '', sourceKind: 'plain' })).toBeNull();
    expect(sourceFamilyLeaves(roots.stagingDir, { sourceJobId: 'bad', sourceKind: 'plain' })).toBeNull();
    expect(sourceFamilyLeaves(roots.stagingDir, { sourceJobId: JOB_ID, sourceKind: 'unknown' })).toBeNull();
    expect(sourceFamilyLeaves(roots.stagingDir, { sourceJobId: JOB_ID, sourceKind: 'plain' }).family).toEqual([
      `backup-export-${JOB_ID}.zip.tmp`, `backup-export-${JOB_ID}.zip`, `backup-export-${JOB_ID}.d`
    ]);
    expect(sourceFamilyLeaves(roots.stagingDir, { sourceJobId: OTHER_JOB_ID, sourceKind: 'managed' }).family).toEqual([
      `managed-export-${OTHER_JOB_ID}.zip`, `managed-export-${OTHER_JOB_ID}.receipt.json`,
      `managed-export-${OTHER_JOB_ID}.zip.tmp`, `managed-export-${OTHER_JOB_ID}.d`
    ]);
    const sharedIdentity = { dev: 1, ino: 2, uid: process.getuid(), mode: 0o600,
      nlink: 1, size: 10, mtimeMs: 1, ctimeMs: 2 };
    const plainFamily = { sourceJobId: JOB_ID, sourceKind: 'plain', sourceIdentity: sharedIdentity,
      sourceSelection: null };
    expect(sourceReleaseFamilyKey(plainFamily)).toBe(sourceReleaseFamilyKey({ ...plainFamily,
      sourceIdentity: { ...sharedIdentity } }));
    expect(sourceReleaseFamilyKey(plainFamily)).not.toBe(sourceReleaseFamilyKey({ ...plainFamily,
      sourceKind: 'managed', sourceSelection: { mode: 'managed-key' } }));
    expect(sourceReleaseFamilyKey(plainFamily)).not.toBe(sourceReleaseFamilyKey({ ...plainFamily,
      sourceIdentity: { ...sharedIdentity, ino: sharedIdentity.ino + 1 } }));
    expect(cleanupPlainSourceFamily({ stagingDir: roots.stagingDir,
      attempt: { sourceJobId: OTHER_JOB_ID, sourceKind: 'managed' } }))
      .toEqual({ complete: false, uncertain: true });
    expect(inspectSourceFamily()).toEqual({ present: true, unknown: true });
    expect(inspectBoundSourceFile()).toEqual({ present: true, matches: false, uncertain: true });
    expect(cleanupPlainSourceFamily()).toEqual({ complete: false, uncertain: true });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('plain family cleanup is source-identity bound and waits for every auxiliary leaf', () => {
  const roots = prepareRoots('source-fence-plain-cleanup');
  let safeToRemove = false;
  let root;
  try {
    const files = exportJobFilePaths(roots.stagingDir, JOB_ID);
    const bytes = Buffer.from('generated exact source family payload');
    fs.writeFileSync(files.readyPath, bytes, { flag: 'wx', mode: 0o600 });
    const attempt = { sourceJobId: JOB_ID, sourceKind: 'plain', sourceIdentity: sourceIdentity(files.readyPath) };
    root = openPrivateStagingRoot(fs, path, roots.stagingDir, false);

    expect(inspectSourceFamily({ stagingDir: roots.stagingDir, root, attempt })).toEqual({ present: true, unknown: false });
    expect(inspectBoundSourceFile({ stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: true, matches: true, uncertain: false });
    const wrongIdentity = { ...attempt, sourceIdentity: { ...attempt.sourceIdentity, ino: attempt.sourceIdentity.ino + 1 } };
    expect(inspectBoundSourceFile({ fs, path, stagingDir: roots.stagingDir, root, attempt: wrongIdentity }))
      .toEqual({ present: true, matches: false, uncertain: false });
    expect(cleanupPlainSourceFamily({ fs, path, stagingDir: roots.stagingDir, root, attempt: wrongIdentity }))
      .toEqual({ complete: false, uncertain: false });
    expect(fs.readFileSync(files.readyPath)).toEqual(bytes);

    fs.writeFileSync(files.tmpPath, 'generated unfinished temp', { flag: 'wx', mode: 0o600 });
    expect(cleanupPlainSourceFamily({ stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: false });
    expect(fs.existsSync(files.readyPath)).toBe(true);
    fs.unlinkSync(files.tmpPath);

    let sourcePathChecks = 0;
    const missingRaceFs = Object.create(fs);
    missingRaceFs.lstatSync = (file, ...args) => {
      if (path.basename(String(file)) === path.basename(files.readyPath) && ++sourcePathChecks === 2) {
        throw Object.assign(new Error('generated source leaf disappeared'), { code: 'ENOENT' });
      }
      return fs.lstatSync(file, ...args);
    };
    expect(cleanupPlainSourceFamily({ fs: missingRaceFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: false });
    expect(fs.existsSync(files.readyPath)).toBe(true);

    sourcePathChecks = 0;
    const statFaultFs = Object.create(fs);
    statFaultFs.lstatSync = (file, ...args) => {
      if (path.basename(String(file)) === path.basename(files.readyPath) && ++sourcePathChecks === 2) {
        throw Object.assign(new Error('generated source stat failure'), { code: 'EIO' });
      }
      return fs.lstatSync(file, ...args);
    };
    expect(cleanupPlainSourceFamily({ fs: statFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: false });
    expect(fs.existsSync(files.readyPath)).toBe(true);

    const symlinkFs = Object.create(fs);
    let sourceFd;
    symlinkFs.openSync = (file, ...args) => {
      const fd = fs.openSync(file, ...args);
      if (String(file).endsWith(path.basename(files.readyPath))) sourceFd = fd;
      return fd;
    };
    symlinkFs.realpathSync = (file, ...args) => String(file) === `/proc/self/fd/${sourceFd}`
      ? path.join(roots.root, 'generated-substituted-source') : fs.realpathSync(file, ...args);
    expect(inspectBoundSourceFile({ fs: symlinkFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: true, matches: false, uncertain: false });

    const clean = cleanupPlainSourceFamily({ stagingDir: roots.stagingDir, root, attempt });
    expect(clean).toEqual({ complete: true, uncertain: false });
    expect(cleanupPlainSourceFamily({ stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: true, uncertain: false });
    expect(inspectSourceFamily({ stagingDir: roots.stagingDir, root, attempt })).toEqual({ present: false, unknown: false });
    expect(inspectBoundSourceFile({ stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: false, matches: false, uncertain: false });
    fs.mkdirSync(files.readyPath, { mode: 0o700 });
    expect(cleanupPlainSourceFamily({ stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: false });
    fs.rmdirSync(files.readyPath);
    safeToRemove = true;
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('fixed-leaf errors and actual close faults remain uncertain without retrying a reader FD', () => {
  const roots = prepareRoots('source-fence-inspection-faults');
  let safeToRemove = false;
  let root;
  try {
    const files = exportJobFilePaths(roots.stagingDir, JOB_ID);
    fs.writeFileSync(files.readyPath, 'generated inspection source', { flag: 'wx', mode: 0o600 });
    const attempt = { sourceJobId: JOB_ID, sourceKind: 'plain', sourceIdentity: sourceIdentity(files.readyPath) };
    root = openPrivateStagingRoot(fs, path, roots.stagingDir, false);
    const leaves = sourceFamilyLeaves(roots.stagingDir, attempt);
    let familyStatCalls = 0;
    const familyFaultFs = Object.create(fs);
    familyFaultFs.lstatSync = (file, ...args) => {
      if (path.basename(String(file)) === leaves.source && ++familyStatCalls === 1) {
        throw Object.assign(new Error('generated fixed-leaf stat error'), { code: 'EIO' });
      }
      return fs.lstatSync(file, ...args);
    };
    expect(inspectSourceFamily({ fs: familyFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: false, unknown: true });
    familyStatCalls = 0;
    expect(inspectBoundSourceFile({ fs: familyFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: false, matches: false, uncertain: true });
    familyStatCalls = 0;
    expect(cleanupPlainSourceFamily({ fs: familyFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: true });

    let auxiliaryCalls = 0;
    const auxiliaryFaultFs = Object.create(fs);
    auxiliaryFaultFs.lstatSync = (file, ...args) => {
      if (path.basename(String(file)) === leaves.auxiliary[0] && ++auxiliaryCalls === 2) {
        throw Object.assign(new Error('generated auxiliary stat error'), { code: 'EACCES' });
      }
      return fs.lstatSync(file, ...args);
    };
    expect(cleanupPlainSourceFamily({ fs: auxiliaryFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: true });

    const missingSourceFaultFs = Object.create(fs);
    let sourceCalls = 0;
    missingSourceFaultFs.lstatSync = (file, ...args) => {
      if (path.basename(String(file)) === leaves.source && ++sourceCalls === 2) {
        throw Object.assign(new Error('generated source missing during cleanup'), { code: 'ENOENT' });
      }
      return fs.lstatSync(file, ...args);
    };
    expect(cleanupPlainSourceFamily({ fs: missingSourceFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ complete: false, uncertain: false });

    let closeCalls = 0;
    const closeFaultFs = Object.create(fs);
    closeFaultFs.closeSync = fd => {
      const stat = fs.fstatSync(fd);
      const isSource = stat.dev === attempt.sourceIdentity.dev && stat.ino === attempt.sourceIdentity.ino;
      fs.closeSync(fd);
      if (isSource) { closeCalls++; throw Object.assign(new Error('generated source close error'), { code: 'EIO' }); }
    };
    expect(inspectBoundSourceFile({ fs: closeFaultFs, path, stagingDir: roots.stagingDir, root, attempt }))
      .toEqual({ present: true, matches: true, uncertain: true });
    expect(closeCalls).toBe(1);
    expect(fs.existsSync(files.readyPath)).toBe(true);
    safeToRemove = true;
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('bound private receipt verification is size-limited, digest-bound, and zeroes bounded bytes', () => {
  const roots = prepareRoots('source-fence-bounded-receipt');
  let safeToRemove = false;
  let root;
  try {
    const receiptPath = path.join(roots.stagingDir, 'generated.receipt.json');
    const contents = Buffer.from('{"version":1,"generated":true}');
    fs.writeFileSync(receiptPath, contents, { mode: 0o600 });
    const stat = fs.lstatSync(receiptPath);
    const expectedIdentity = { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
      nlink: stat.nlink, size: stat.size };
    const expectedDigest = crypto.createHash('sha256').update(contents).digest('hex');
    const observedFs = Object.create(fs);
    let bytesRead = 0;
    let closeCalls = 0;
    let readBuffer;
    observedFs.readSync = (fd, buffer, offset, length, position) => {
      const count = fs.readSync(fd, buffer, offset, length, position);
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === receiptPath) {
        bytesRead += count;
        readBuffer = buffer;
      }
      return count;
    };
    observedFs.closeSync = fd => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === receiptPath) closeCalls++;
      return fs.closeSync(fd);
    };
    root = openPrivateStagingRoot(fs, path, roots.stagingDir, false);

    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: path.basename(receiptPath),
      expectedIdentity, expectedDigest })).toBe(true);
    expect({ bytesRead, closeCalls, zeroed: readBuffer.equals(Buffer.alloc(contents.length)) })
      .toEqual({ bytesRead: contents.length, closeCalls: 1, zeroed: true });

    const tampered = Buffer.from(contents);
    tampered[0] = 0x5b;
    fs.writeFileSync(receiptPath, tampered, { mode: 0o600 });
    bytesRead = 0;
    closeCalls = 0;
    readBuffer = null;
    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: path.basename(receiptPath),
      expectedIdentity, expectedDigest })).toBe(false);
    expect({ bytesRead, closeCalls, zeroed: readBuffer.equals(Buffer.alloc(tampered.length)) })
      .toEqual({ bytesRead: tampered.length, closeCalls: 1, zeroed: true });

    fs.writeFileSync(receiptPath, Buffer.alloc(RECEIPT_LIMIT + 1, 0x41), { mode: 0o600 });
    bytesRead = 0;
    closeCalls = 0;
    readBuffer = null;
    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: path.basename(receiptPath),
      expectedIdentity, expectedDigest })).toBe(false);
    expect({ bytesRead, closeCalls, readBuffer }).toEqual({ bytesRead: 0, closeCalls: 1, readBuffer: null });
    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: '../generated.receipt.json',
      expectedIdentity, expectedDigest })).toBe(false);
    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: path.basename(receiptPath),
      expectedIdentity, expectedDigest: 'not-a-digest' })).toBe(false);
    expect(verifyBoundPrivateReceipt({ fs: observedFs, root, leaf: path.basename(receiptPath),
      expectedIdentity })).toBe(false);
    expect(verifyBoundPrivateReceipt()).toBe(false);
    safeToRemove = true;
  } finally {
    if (root?.fd !== undefined) fs.closeSync(root.fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});
