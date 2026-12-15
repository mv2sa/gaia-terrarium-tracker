'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');

const { createBackupRouter } = require('../../../routes/backup');
const { createBackupArchive } = require('../../../lib/backup-export');
const {
  readZipEntryBuffer,
  assertNoSymlinkPathComponents
} = require('../../../lib/archive-helper');
const {
  decodeBackupBase64,
  readBackupManifest,
  fileTargetPath,
  RestorePreviewError,
  buildRestorePreview
} = require('../../../lib/restore-preview');
const { correctLegacyJsonPaths } = require('../../../lib/legacy-path-correction');
const { cameraConfigurationValidation } = require('../../../lib/camera-filename');
const { assertNotAuthProtectedPath } = require('../../../lib/auth-data-protection');
const { createAtomicWriter, writeFileAtomicFromStream } = require('../../../lib/atomic-write');
const { createSensorAuthorityGroup } = require('../../../lib/server-wiring/sensor-authority-group');
const { buildCrashSyncEnv, waitForSyncSignal } = require('./crash-sync-preload');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function privateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
  return dirPath;
}

function privateFile(filePath, content) {
  privateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  return filePath;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function crashServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
  assert.equal(isPidAlive(pid), false, `Crashed server PID ${pid} must not remain alive`);
}

function statExpectedRoot(dirPath) {
  const st = fs.statSync(dirPath, { bigint: true });
  return {
    dev: st.dev.toString(10),
    ino: st.ino.toString(10),
    uid: st.uid.toString(10),
    mode: Number(st.mode & 0o7777n)
  };
}

function buildLocalDestinationRegistry(id, label, rootDir) {
  return {
    version: 1,
    destinations: [{
      id,
      label,
      kind: 'local',
      root: rootDir,
      expectedRoot: statExpectedRoot(rootDir),
      mount: null
    }]
  };
}

function runRawCameraCli(args, { expectFail = false, timeoutMs = 30000 } = {}) {
  const cliArgs = [
    '-I', '-S', '-B', '-c',
    'import sys; sys.path.insert(0, "."); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
    ...args
  ];
  try {
    const stdout = execFileSync('/usr/bin/python3', cliArgs, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: process.env.TMPDIR || os.tmpdir() },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs
    });
    assert.equal(expectFail, false, `Expected raw_camera_backup ${args[0]} to fail, but succeeded: ${stdout}`);
    return JSON.parse(stdout);
  } catch (error) {
    if (!expectFail) {
      throw new Error(`raw_camera_backup ${args[0]} failed unexpectedly (${error.status}): ${error.stderr || error.message}`);
    }
    assert.equal(error.status, 1, `Expected exit 1 from raw_camera_backup ${args[0]}, got ${error.status}`);
    return JSON.parse(String(error.stderr || '').trim());
  }
}

async function awaitDeliveryTerminal(client, attemptId, maxPolls = 200) {
  const terminal = new Set(['verified', 'failed', 'cancelled', 'completion-uncertain', 'reconciliation-required']);
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const res = await client.requestJson('GET', `/api/backup/deliveries/${attemptId}`);
    if (res.status === 200 && terminal.has(res.body?.status)) {
      return res.body;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Delivery attempt ${attemptId} did not settle within ${maxPolls} polls`);
}

function buildHostileRawZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const rawEntry of entries) {
    const {
      name,
      generalPurposeBitFlag = 0,
      compressionMethod = 0,
      versionMadeBy = 20,
      externalFileAttributes = 0
    } = typeof rawEntry === 'string' ? { name: rawEntry } : rawEntry;
    const nameBuf = Buffer.from(name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(generalPurposeBitFlag, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(generalPurposeBitFlag, 8);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(0, 20);
    central.writeUInt32LE(0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalFileAttributes >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const localData = Buffer.concat(localParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localData.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localData, centralDir, eocd]);
}

function assertRedacted(value, forbiddenTokens = []) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const token of forbiddenTokens) {
    if (typeof token === 'string' && token.length > 0) {
      assert.equal(serialized.includes(token), false, `Payload leaked forbidden token: ${token}`);
    }
  }
  assert.equal(
    /owner-password|tt_session|backup-recovery-key\.json|"material"|SYNTHETIC_API_TOKEN/i.test(serialized),
    false,
    'Payload leaked sensitive credential or recovery-material marker'
  );
}

function isValidTrendDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
  const parsed = new Date(`${dateStr}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
}

function mountRealBackupRouter(dataEnv, overrides = {}) {
  const notesDir = dataEnv.NOTES_DIR;
  const registryPath = path.join(notesDir, 'terrariums.json');
  const fsImpl = overrides.fs || fs;
  const loadRegistry = overrides.loadRegistry || (() => (
    fsImpl.existsSync(registryPath)
      ? JSON.parse(fsImpl.readFileSync(registryPath, 'utf8'))
      : { default_terrarium: null, terrariums: [] }
  ));
  const saveRegistry = overrides.saveRegistry || (registry => {
    privateFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
  });
  const getRegistryTerrariums = registry => (
    Array.isArray(registry?.terrariums) ? registry.terrariums : []
  ).filter(item => item && typeof item.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.id));
  const timers = [];

  const atomicWriter = createAtomicWriter({ fs: fsImpl });
  const deps = {
    fs: fsImpl,
    path,
    crypto,
    notesDir,
    registryFile: registryPath,
    parseRestoreArchiveUpload: (_req, _res, next) => next(),
    createBackupArchive,
    decodeBackupBase64,
    readBackupManifest,
    readZipEntryBuffer,
    assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath,
    buildRestorePreview,
    fileTargetPath,
    RestorePreviewError,
    correctLegacyJsonPaths,
    loadRegistry,
    saveRegistry,
    getRegistryTerrariums,
    cameraConfigurationValidation,
    writeFileAtomic: (target, content) => {
      fsImpl.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      atomicWriter.writeFileAtomic(target, content);
    },
    writeFileAtomicFromStream: (target, readable, opts) => writeFileAtomicFromStream(fsImpl, target, readable, opts),
    isValidTrendDate,
    getLocalDateStr: (date = new Date('2026-10-16T12:00:00Z')) => date.toISOString().slice(0, 10),
    backupExportJobs: new Map(),
    backupExportState: { activeJobId: null },
    env: {
      BACKUP_EXPORT_STAGING_DIR: dataEnv.BACKUP_EXPORT_STAGING_DIR,
      BACKUP_RESTORE_STAGING_DIR: dataEnv.BACKUP_RESTORE_STAGING_DIR,
      ...(overrides.env || {})
    },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    setImmediateFn: fn => setImmediate(fn),
    setIntervalFn: () => {
      const handle = { unref: () => {} };
      timers.push(handle);
      return handle;
    },
    nowFn: () => Date.now(),
    dateFactory: () => new Date('2026-10-16T12:00:00.000Z'),
    Database,
    ...overrides
  };

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  const router = createBackupRouter(deps);
  app.use(router);
  return { client: request(app), router, deps, timers };
}

function createSnapshotProviderForEnv(dataEnv) {
  const registryPath = path.join(dataEnv.NOTES_DIR, 'terrariums.json');
  const loadRegistry = () => (
    fs.existsSync(registryPath)
      ? JSON.parse(fs.readFileSync(registryPath, 'utf8'))
      : { default_terrarium: null, terrariums: [] }
  );
  const getRegistryTerrariums = registry => (
    Array.isArray(registry?.terrariums) ? registry.terrariums : []
  ).filter(item => item && typeof item.id === 'string');
  const group = createSensorAuthorityGroup({
    env: {
      ...dataEnv,
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10'
    },
    notesDir: dataEnv.NOTES_DIR,
    authDir: path.join(dataEnv.NOTES_DIR, 'auth'),
    registryFile: registryPath,
    loadRegistry,
    getRegistryTerrariums,
    fs,
    Database,
    mediaDir: dataEnv.TIMELAPSE_DIR
  });
  return {
    snapshotProvider: group.snapshotLogicalAuthorityForExport,
    close: () => group.service?.close?.()
  };
}

function seedValidC13CameraFrame(timelapseDir, prefix = 'cw_', dateFolder = '2026/10/15', ts = '20261015120000') {
  fs.rmSync(timelapseDir, { recursive: true, force: true });
  privateDir(timelapseDir);
  const framePath = path.join(timelapseDir, dateFolder, `${prefix}${ts}.jpg`);
  const bytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`bw-c19-camera-${prefix}-${ts}`),
    Buffer.from([0xff, 0xd9])
  ]);
  privateFile(framePath, bytes);
  fs.utimesSync(framePath, new Date('2026-10-15T12:00:00.000Z'), new Date('2026-10-15T12:00:00.000Z'));
  return framePath;
}

module.exports = {
  REPO_ROOT,
  privateDir,
  privateFile,
  isPidAlive,
  crashServer,
  statExpectedRoot,
  buildLocalDestinationRegistry,
  runRawCameraCli,
  awaitDeliveryTerminal,
  buildHostileRawZip,
  assertRedacted,
  mountRealBackupRouter,
  createSnapshotProviderForEnv,
  seedValidC13CameraFrame,
  buildCrashSyncEnv,
  waitForSyncSignal
};
