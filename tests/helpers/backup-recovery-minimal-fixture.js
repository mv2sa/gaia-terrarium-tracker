'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { setupTestInstallation } = require('./backup-recovery-installation');
const { normalizeRecoveryLimits, createOperationContext } = require('../../lib/backup-recovery/resources');
const { createPointIndex, formatPointTag } = require('../../lib/backup-recovery/descriptor');
const { stageApplicationRecoveryDataset } = require('../../lib/backup-recovery/capture');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../../lib/services/keeper-continuity');

const SOURCE_CUTOFF = '2026-10-16T12:00:00.000Z';

function privateDirectory(target) {
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}

function inspectTree(root, nativeId, tag) {
  const nodes = [];
  let fileCount = 0, totalBytes = 0;
  const walk = (directory, relative = '') => {
    for (const name of fs.readdirSync(directory)) {
      const relativePath = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(path.join(directory, name), { bigint: true });
      if (stat.isDirectory()) {
        nodes.push({ relativePath, type: 'dir', inode: String(stat.ino), mtime: new Date(Number(stat.mtimeMs)).toISOString() });
        walk(path.join(directory, name), relativePath);
      } else {
        nodes.push({ relativePath, type: 'file', size: Number(stat.size), inode: String(stat.ino),
          mtime: new Date(Number(stat.mtimeMs)).toISOString() });
        fileCount += 1;
        totalBytes += Number(stat.size);
      }
    }
  };
  walk(root);
  return { nativeId, tags: [tag], nodes, fileCount, totalBytes };
}

let cachedTemplate = null;

function fixTreePermissions(root) {
  const stat = fs.statSync(root);
  if (stat.isDirectory()) {
    fs.chmodSync(root, 0o700);
    for (const f of fs.readdirSync(root)) {
      fixTreePermissions(path.join(root, f));
    }
  } else {
    fs.chmodSync(root, 0o600);
  }
}

async function createMinimalCaptureFixture(base, limits = {}) {
  const normalizedLimits = normalizeRecoveryLimits(limits);
  const limitsKey = JSON.stringify(normalizedLimits);
  const nativeIds = { app: 'a'.repeat(64), media: 'b'.repeat(64) };

  if (!cachedTemplate || cachedTemplate.limitsKey !== limitsKey) {
    const templateBase = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bw-c20-min-fixture-tpl-'));
    fs.chmodSync(templateBase, 0o700);
    const installationDir = path.join(templateBase, 'captured-installation');
    const installation = setupTestInstallation(installationDir);
    const appStagingDir = privateDirectory(path.join(templateBase, 'extracted-app'));
    const mediaStagingDir = privateDirectory(path.join(templateBase, 'extracted-media'));
    const scratchParent = privateDirectory(path.join(templateBase, 'capture-scratch'));
    const operationContext = createOperationContext({ scratchParent, limits: normalizedLimits });
    const scratchDir = privateDirectory(path.join(operationContext.dir, 'capture-work'));
    try {
      const capture = await stageApplicationRecoveryDataset({
        sourcePaths: installation.roots,
        sourceCutoff: SOURCE_CUTOFF,
        appStagingDir,
        mediaStagingDir,
        scratchDir,
        Database,
        fs,
        createSensorAuthorityService,
        createKeeperContinuityService,
        limits: normalizedLimits,
        check: operationContext.check,
        reserveTempBytes: operationContext.reserveTempBytes
      });
      const point = createPointIndex({ pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sourceCutoff: SOURCE_CUTOFF,
        nativeIds, manifestSha256: capture.manifestSha256 });
      cachedTemplate = { limitsKey, templateBase, installationDir, appStagingDir, mediaStagingDir, capture, point };
    } finally {
      operationContext.cleanup();
    }
  }

  if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const installationDir = path.join(base, 'captured-installation');
  const appStagingDir = privateDirectory(path.join(base, 'extracted-app'));
  const mediaStagingDir = privateDirectory(path.join(base, 'extracted-media'));
  fs.cpSync(cachedTemplate.installationDir, installationDir, { recursive: true });
  fs.cpSync(cachedTemplate.appStagingDir, appStagingDir, { recursive: true });
  fs.cpSync(cachedTemplate.mediaStagingDir, mediaStagingDir, { recursive: true });
  fixTreePermissions(installationDir);
  fixTreePermissions(appStagingDir);
  fixTreePermissions(mediaStagingDir);

  const sourceDir = path.join(installationDir, 'source');
  const installation = {
    sourceDir,
    roots: {
      N: path.join(sourceDir, 'notes'),
      R: path.join(sourceDir, 'resident-profile-authority'),
      T: path.join(sourceDir, 'timelapse'),
      A: path.join(sourceDir, 'sensor-authority')
    }
  };
  const tag = formatPointTag({ pointId: cachedTemplate.point.pointId, cutoffEpochMs: Date.parse(cachedTemplate.point.sourceCutoff) });
  return {
    installation,
    appStagingDir,
    mediaStagingDir,
    capture: cachedTemplate.capture,
    point: cachedTemplate.point,
    appInspection: inspectTree(appStagingDir, nativeIds.app, tag),
    mediaInspection: inspectTree(mediaStagingDir, nativeIds.media, tag),
    limits: normalizedLimits
  };
}

module.exports = { SOURCE_CUTOFF, privateDirectory, createMinimalCaptureFixture };
