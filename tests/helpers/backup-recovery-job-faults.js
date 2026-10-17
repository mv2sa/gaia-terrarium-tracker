'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createApplyContextFactory } = require('../../scripts/blue-whale-apply-context');
const { createMinimalCaptureFixture, privateDirectory } = require('./backup-recovery-minimal-fixture');
const { setupTestInstallation } = require('./backup-recovery-installation');
const { createOperationContext, normalizeRecoveryLimits } = require('../../lib/backup-recovery/resources');

const LIMITS_INPUT = Object.freeze({
  maxEntries: 5000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxPrivateSnapshotBytes: 512 * 1024 * 1024,
  maxScratchBytes: 2 * 1024 * 1024 * 1024,
  maxDurationMs: 120000
});

function createSandbox(tempRoots, prefix = 'bw-c20-mat-safety-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempRoots.push(dir);
  return dir;
}

function createProtectedSet(base, scratchDir, jobStore) {
  return {
    repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
    scratch: [scratchDir, jobStore],
    caches: [path.join(base, 'cache')],
    credentials: [path.join(base, 'creds')]
  };
}

function createOpContext(base, prefix, limits) {
  const parent = privateDirectory(path.join(base, `${prefix}-scratch`));
  return createOperationContext({ scratchParent: parent, prefix, limits });
}

function createTestApplyContextFactory() {
  return {
    factory: createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database })
  };
}

function mutateStagedAppFile(fixture, relativePath, newBuffer, manifestModifier = null) {
  const fullPath = path.join(fixture.appStagingDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fullPath, newBuffer, { mode: 0o600 });
  const newSha = crypto.createHash('sha256').update(newBuffer).digest('hex');
  const newInode = String(fs.statSync(fullPath).ino);

  const manifestPath = path.join(fixture.appStagingDir, 'backup-manifest.json');
  let manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files = manifest.files.map(f => {
    if (f.path === relativePath) return { ...f, size: newBuffer.length, sha256: newSha };
    return f;
  });
  if (manifestModifier) manifest = manifestModifier(manifest, newBuffer, newSha);

  const newManifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  fs.writeFileSync(manifestPath, newManifestBytes, { mode: 0o600 });
  const newManifestSha = crypto.createHash('sha256').update(newManifestBytes).digest('hex');
  const manifestInode = String(fs.statSync(manifestPath).ino);

  let updatedNodes = fixture.appInspection.nodes.map(n => {
    if (n.relativePath === 'backup-manifest.json') {
      return { ...n, size: newManifestBytes.length, inode: manifestInode };
    }
    if (n.relativePath === relativePath) {
      return { ...n, size: newBuffer.length, inode: newInode };
    }
    return n;
  });

  if (!updatedNodes.some(n => n.relativePath === relativePath)) {
    updatedNodes.push({
      relativePath,
      type: 'file',
      size: newBuffer.length,
      inode: newInode,
      mtime: fixture.point.sourceCutoff
    });
  }

  const totalBytes = updatedNodes.filter(n => n.type === 'file').reduce((sum, n) => sum + n.size, 0);
  const fileCount = updatedNodes.filter(n => n.type === 'file').length;

  return {
    point: { ...fixture.point, manifestSha256: newManifestSha },
    appInspection: {
      ...fixture.appInspection,
      nodes: updatedNodes,
      totalBytes,
      fileCount
    }
  };
}

function mutateStagedMediaFile(fixture, relativePath, newBuffer) {
  const fullPath = path.join(fixture.mediaStagingDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fullPath, newBuffer, { mode: 0o600 });
  const newInode = String(fs.statSync(fullPath).ino);

  let updatedNodes = fixture.mediaInspection.nodes.map(n => {
    if (n.relativePath === relativePath) {
      return { ...n, size: newBuffer.length, inode: newInode };
    }
    return n;
  });

  if (!updatedNodes.some(n => n.relativePath === relativePath)) {
    updatedNodes.push({
      relativePath,
      type: 'file',
      size: newBuffer.length,
      inode: newInode,
      mtime: fixture.point.sourceCutoff
    });
  }

  const totalBytes = updatedNodes.filter(n => n.type === 'file').reduce((sum, n) => sum + n.size, 0);
  const fileCount = updatedNodes.filter(n => n.type === 'file').length;

  return {
    mediaInspection: {
      ...fixture.mediaInspection,
      nodes: updatedNodes,
      totalBytes,
      fileCount
    }
  };
}

function cleanDirectoryPartials(dir) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) cleanDirectoryPartials(p);
    else if (f.includes('.partial')) fs.rmSync(p, { force: true });
  }
}

function runPreviewHelper(fixture, dest, op, protectedSet, extra = {}) {
  const { runPreviewValidation } = require('../../lib/backup-recovery/materialize');
  return runPreviewValidation({
    point: fixture.point,
    extractedAppDir: fixture.appStagingDir,
    extractedMediaDir: fixture.mediaStagingDir,
    destinationRoot: dest,
    limits: fixture.limits,
    protectedPaths: protectedSet,
    operationContext: op,
    appInspection: fixture.appInspection,
    mediaInspection: fixture.mediaInspection,
    ...extra
  });
}

function makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, extra = {}) {
  const Database = require('better-sqlite3');
  return {
    point: fixture.point,
    confirmationHash: preview.confirmationHash,
    extractedAppDir: fixture.appStagingDir,
    extractedMediaDir: fixture.mediaStagingDir,
    destinationRoot: dest,
    limits: fixture.limits,
    protectedPaths: protectedSet,
    operationContext: op,
    restoreStagingDir: store,
    createApplyContext: factory,
    appInspection: fixture.appInspection,
    mediaInspection: fixture.mediaInspection,
    Database,
    ...extra
  };
}

async function runEdgePreview(fixture, base, name, limits, extra = {}) {
  const dest = privateDirectory(path.join(base, `dest-${name}`));
  const op = createOpContext(base, name, limits);
  const prot = createProtectedSet(base, op.dir, path.join(base, `jobs-${name}`));
  const prev = await runPreviewHelper(fixture, dest, op, prot, extra);
  const store = privateDirectory(path.join(base, `store-${name}`));
  return { dest, op, prot, prev, store };
}

module.exports = {
  LIMITS_INPUT,
  createSandbox,
  createProtectedSet,
  createOpContext,
  createTestApplyContextFactory,
  mutateStagedAppFile,
  mutateStagedMediaFile,
  cleanDirectoryPartials,
  runPreviewHelper,
  makeMaterializeArgs,
  runEdgePreview
};
