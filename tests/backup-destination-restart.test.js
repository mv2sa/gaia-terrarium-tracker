'use strict';

const { fork } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupDestinationJournal, INDEX_FILE, TEMP_FILE, MAX_INDEX_BYTES,
  validateAttempt, validateIndex, MAX_ATTEMPTS } =
  require('../lib/backup-destination-journal');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { exportJobFilePaths, sweepExportStagingDir } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

jest.setTimeout(20_000);

const PLAIN_JOB_ID = '00000000-0000-4000-8000-000000000101';
const MANAGED_JOB_ID = '00000000-0000-4000-8000-000000000102';
const PLAIN_ATTEMPT_ID = '00000000-0000-4000-8000-000000000201';
const MANAGED_ATTEMPT_ID = '00000000-0000-4000-8000-000000000202';

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = path.join(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'generated-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'habitat-1',
    terrariums: [{ id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }]
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot };
}

function sourceIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function readLease(lease) {
  return (async () => {
    const digest = crypto.createHash('sha256');
    let bytes = 0;
    for await (const chunk of lease.stream) { digest.update(chunk); bytes += chunk.length; }
    await lease.closed;
    const closed = await lease.release();
    return { bytes, sha256: digest.digest('hex'), closed };
  })();
}

async function hashFile(filePath) {
  const digest = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
    digest.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: digest.digest('hex') };
}

function workerEnvironment() {
  const nodeModulesRoot = path.dirname(path.dirname(require.resolve('archiver')));
  const values = {
    PATH: process.env.PATH || '',
    NODE_PATH: process.env.NODE_PATH || nodeModulesRoot,
    TMPDIR: process.env.TMPDIR || '/tmp/opencode',
    TZ: process.env.TZ || 'Etc/UTC'
  };
  return values;
}

function waitForWorkerReady(child) {
  return new Promise((resolve, reject) => {
    const onMessage = message => {
      if (message?.type === 'ready') resolve(message);
      else if (message?.type === 'failed') reject(new Error(`C09 restart worker failed at ${message.step}: ${message.code}`));
    };
    child.on('message', onMessage);
    child.once('error', () => reject(new Error('C09 restart worker could not start.')));
    child.once('close', (code, signal) => {
      reject(new Error(`C09 restart worker closed before ready (${code ?? 'no-code'}, ${signal || 'no-signal'}).`));
    });
  });
}

test('durable attempt records rehydrate exact source fences and release only after verified completion', () => {
  const roots = prepareRoots('journal');
  let safeToRemove = false;
  try {
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map() });
    artifacts.initialize();
    const sourcePath = exportJobFilePaths(roots.stagingDir, PLAIN_JOB_ID).readyPath;
    const sourceBytes = Buffer.from('generated immutable portable archive bytes');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const digest = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const record = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000301', sourceJobId: PLAIN_JOB_ID,
      sourceSha256: digest, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    const journal = artifacts.destinationJournal;
    const created = journal.createAttempt(record);
    expect(created.sourceHold).toBe(true);
    expect(Object.isFrozen(created)).toBe(true);
    expect(Object.isFrozen(created.sourceIdentity)).toBe(true);
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    const idempotent = journal.findByIdempotencyKey(record.idempotencyKey);
    expect(idempotent.attemptId).toBe(PLAIN_ATTEMPT_ID);
    expect(Object.isFrozen(idempotent)).toBe(true);
    expect(Object.isFrozen(journal.sourceForConsumer(PLAIN_ATTEMPT_ID).sourceIdentity)).toBe(true);
    expect(journal.status().hasSourceHolds).toBe(true);
    const pending = journal.listPending();
    expect(pending).toHaveLength(1);
    expect(Object.isFrozen(pending)).toBe(true);
    expect(Object.isFrozen(pending[0].destinationIdentity)).toBe(true);

    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const serialized = fs.readFileSync(indexPath, 'utf8');
    expect(fs.lstatSync(indexPath).mode & 0o7777).toBe(0o600);
    expect(serialized).not.toContain(roots.root);
    expect(serialized).not.toContain('passphrase');
    expect(serialized).not.toContain('sessionId');

    const restarted = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(restarted.loadBeforeCleanup()).toMatchObject({ loaded: true, blocked: false, attempts: 1 });
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    expect(() => restarted.updateAttempt(PLAIN_ATTEMPT_ID, {
      status: 'verified', phase: 'complete', sourceHold: false, updatedAt: 1001
    })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);

    const target = destinationIdentity(roots.destinationRoot);
    const fileIdentity = { dev: target.dev, ino: 8, uid: process.getuid(), mode: 0o600,
      nlink: 1, size: sourceBytes.length };
    const tempIdentity = { ...fileIdentity, ino: 7, size: 0 };
    const receiptIdentity = { ...fileIdentity, ino: 9, size: 256 };
    expect(() => restarted.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'copying', phase: 'temp-owned',
      tempIdentity, updatedAt: 1002 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1002 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1003 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'temp-owned', tempIdentity, updatedAt: 1004 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'copying', copiedBytes: sourceBytes.length, updatedAt: 1005 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'verifying', phase: 'readback',
      outputSha256: digest, outputBytes: sourceBytes.length, updatedAt: 1006 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'publication-intent', updatedAt: 1007 });
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'published', tempIdentity: null,
      publishedIdentity: fileIdentity, updatedAt: 1008 });
    expect(() => restarted.updateAttempt(PLAIN_ATTEMPT_ID, { publishedIdentity: null,
      updatedAt: 1009 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    restarted.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'receipt-published', receiptIdentity,
      verifiedAt: 1010, updatedAt: 1010 });
    expect(() => restarted.updateAttempt(PLAIN_ATTEMPT_ID, { verifiedAt: 1011, updatedAt: 1011 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    let renames = 0;
    let verifiedHoldWasDurable = false;
    const nativeRename = fs.renameSync.bind(fs);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      const result = nativeRename(from, to);
      renames++;
      if (renames === 1) {
        const persisted = JSON.parse(fs.readFileSync(path.join(roots.stagingDir, INDEX_FILE), 'utf8'));
        verifiedHoldWasDurable = persisted.attempts[0].status === 'verified' &&
          persisted.attempts[0].sourceHold === true && persisted.attempts[0].verifiedAt === 1010;
      }
      return result;
    });
    try {
      restarted.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'verified', phase: 'complete',
        sourceHold: false, updatedAt: 1011, outputSha256: digest, outputBytes: sourceBytes.length });
    } finally { renameSpy.mockRestore(); }
    expect(renames).toBe(2);
    expect(verifiedHoldWasDurable).toBe(true);
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    expect(restarted.sourceForConsumer(PLAIN_ATTEMPT_ID)).toBeNull();
    expect(restarted.needsSourceReleaseReconciliation(PLAIN_ATTEMPT_ID)).toBe(true);
    expect(restarted.listPending()).toHaveLength(1);
    expect(fs.existsSync(sourcePath)).toBe(true);
    const releasedProvider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map(), destinationJournal: restarted });
    releasedProvider.initialize();
    expect(releasedProvider.reconcileSourceRelease(PLAIN_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(false);
    expect(restarted.listPending()).toEqual([]);
    expect(restarted.status().hasSourceHolds).toBe(false);
    expect(fs.existsSync(sourcePath)).toBe(false);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('invalid or unknown durable hold metadata fences every legacy cleanup candidate', () => {
  const roots = prepareRoots('invalid-index');
  let safeToRemove = false;
  try {
    fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
    fs.chmodSync(roots.stagingDir, 0o700);
    const managedSelection = { mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000401',
      keyId: '00000000-0000-4000-8000-000000000402', fingerprint: 'c'.repeat(64), expectedRevision: 7 };
    const initialManager = createBackupManagedExportStaging({ stagingDir: roots.stagingDir, ttlMs: 0, nowFn: () => 2000 });
    initialManager.initialize();
    const managedPaths = initialManager.reserve(MANAGED_JOB_ID, managedSelection);
    const managedBytes = Buffer.from('generated managed completion evidence');
    fs.writeFileSync(managedPaths.archivePath, managedBytes, { flag: 'wx', mode: 0o600 });
    initialManager.publishCompletion({ jobId: MANAGED_JOB_ID, selection: managedSelection,
      archive: { path: managedPaths.archivePath, size: managedBytes.length,
        sha256: crypto.createHash('sha256').update(managedBytes).digest('hex') }, completedAt: 1000 });
    const legacy = path.join(roots.stagingDir, `backup-export-${PLAIN_JOB_ID}.zip`);
    fs.writeFileSync(legacy, 'generated-held-source', { flag: 'wx', mode: 0o600 });
    const unrelatedLegacy = path.join(roots.stagingDir, 'backup-export-00000000-0000-4000-8000-000000000109.zip');
    fs.writeFileSync(unrelatedLegacy, 'generated unrelated legacy orphan', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(roots.stagingDir, INDEX_FILE), '{invalid generated journal', { mode: 0o600 });
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(journal.loadBeforeCleanup()).toMatchObject({ blocked: true, preserveAll: true });
    expect(journal.status().hasSourceHolds).toBe(true);
    expect(() => journal.listPending()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map(), destinationJournal: journal,
      nowFn: () => 2000,
      managedExportStagingFactory: options => createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn: () => 2000 }) });
    artifacts.initialize();
    expect(artifacts.isSourcePreserved(PLAIN_JOB_ID)).toBe(true);
    expect(artifacts.isSourcePreserved(MANAGED_JOB_ID)).toBe(true);
    expect(artifacts.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(artifacts.managedExportStaging.cleanupExpired()).toBe(true);
    expect(fs.existsSync(legacy)).toBe(true);
    expect(fs.existsSync(unrelatedLegacy)).toBe(true);
    expect(fs.existsSync(managedPaths.archivePath)).toBe(true);
    expect(fs.existsSync(managedPaths.receiptPath)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('a fresh provider reloads pending plain and managed sources before expired cleanup after child termination', async () => {
  const roots = prepareRoots('child-restart');
  let safeToRemove = false;
  const workerPath = require.resolve('./helpers/backup-destination-restart-worker.js');
  const child = fork(workerPath, [roots.root], {
    cwd: path.resolve(__dirname, '..'),
    execPath: process.execPath,
    execArgv: [],
    env: workerEnvironment(),
    silent: true
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const closePromise = once(child, 'close');
  let childClosed = false;
  try {
    const ready = await waitForWorkerReady(child);
    expect(ready.plain.jobId).toBe(PLAIN_JOB_ID);
    expect(ready.managed.jobId).toBe(MANAGED_JOB_ID);
    expect(ready.plain.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ready.managed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(child.kill('SIGTERM')).toBe(true);
    const [exitCode, signal] = await closePromise;
    childClosed = true;
    expect(exitCode).toBeNull();
    expect(signal).toBe('SIGTERM');

    const expectedPlain = await hashFile(exportJobFilePaths(roots.stagingDir, PLAIN_JOB_ID).readyPath);
    const expectedManaged = await hashFile(path.join(roots.stagingDir, `managed-export-${MANAGED_JOB_ID}.zip`));
    expect(ready.plain).toMatchObject(expectedPlain);
    expect(ready.managed).toMatchObject(expectedManaged);

    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, nowFn: () => 2000 });
    let holdVisibleAtManagedInitialize = false;
    const provider = createBackupExportArtifacts({
      env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
      notesDir: roots.notesDir,
      backupExportJobs: new Map(),
      destinationJournal: journal,
      nowFn: () => 2000,
      managedExportStagingFactory: options => {
        const manager = createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn: () => 2000 });
        return { ...manager, initialize() {
          holdVisibleAtManagedInitialize = options.isSourcePreserved(PLAIN_JOB_ID) &&
            options.isSourcePreserved(MANAGED_JOB_ID);
          return manager.initialize();
        } };
      }
    });
    const realManager = provider.managedExportStaging;
    const plainBeforeCleanup = journal.holdsSourceJob(PLAIN_JOB_ID);
    const managedBeforeCleanup = journal.holdsSourceJob(MANAGED_JOB_ID);
    expect(plainBeforeCleanup).toBe(true);
    expect(managedBeforeCleanup).toBe(true);
    provider.initialize();
    expect(provider.state().journal).toMatchObject({ loaded: true, blocked: false, attempts: 2 });
    expect(realManager.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    const plainPath = exportJobFilePaths(roots.stagingDir, PLAIN_JOB_ID).readyPath;
    const managedPaths = realManager.filePaths(MANAGED_JOB_ID);
    expect(fs.existsSync(plainPath)).toBe(true);
    expect(fs.existsSync(managedPaths.archivePath)).toBe(true);
    expect(fs.existsSync(managedPaths.receiptPath)).toBe(true);
    expect(realManager.cleanupJob(MANAGED_JOB_ID)).toBe(false);
    expect(realManager.cleanupExpired()).toBe(true);
    expect(fs.existsSync(managedPaths.archivePath)).toBe(true);

    const recovered = [ready.plain, ready.managed];
    for (const source of recovered) {
      expect(() => provider.acquire({ jobId: source.jobId, expectedSha256: '0'.repeat(64),
        expectedBytes: source.bytes, consumerId: source.attemptId })).toThrow(expect.objectContaining({
        code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
      }));
      const handle = provider.acquire({ jobId: source.jobId, expectedSha256: source.sha256,
        expectedBytes: source.bytes, consumerId: source.attemptId });
      const result = await readLease(handle);
      expect(result).toMatchObject({ closed: { closed: true }, bytes: source.bytes, sha256: source.sha256 });
    }
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    expect(journal.holdsSourceJob(MANAGED_JOB_ID)).toBe(true);
    expect(fs.existsSync(plainPath)).toBe(true);
    expect(fs.existsSync(managedPaths.archivePath)).toBe(true);
    expect(holdVisibleAtManagedInitialize).toBe(true);
    safeToRemove = true;
    } finally {
      if (!childClosed) {
        child.kill('SIGTERM');
        await closePromise;
      }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove && childClosed });
  }
}, 20_000);
