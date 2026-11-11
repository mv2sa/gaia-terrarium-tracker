'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RESTIC_PINNED_SHA256 = require('../../lib/backup-engine-restic').RESTIC_PINNED_SHA256;
const RESTIC_VERSION = '0.19.1';
const MAX_ENGINE_BYTES = 100 * 1024 * 1024;
const MAX_SOURCE_GRAPH_ENTRIES = 2048;
const MAX_SOURCE_GRAPH_BYTES = 256 * 1024 * 1024;
const SAFE_FAILURE_CODES = new Set([
  'C20_FA_USAGE_INVALID', 'C20_FA_LINUX_REQUIRED', 'C20_FA_FIXTURE_ROOT_INVALID',
  'C20_FA_FIXTURE_ROOT_NOT_EMPTY', 'C20_FA_ENGINE_DIR_REQUIRED', 'C20_FA_ENGINE_DIR_INVALID',
  'C20_FA_ENGINE_BINARY_INVALID', 'C20_FA_ENGINE_HASH_MISMATCH', 'C20_FA_ENGINE_VERSION_INVALID',
  'C20_FA_NODE_PATH_INVALID', 'C20_FA_RUN_ROOT_INVALID', 'C20_FA_RUN_ROOT_CREATE_FAILED',
  'C20_FA_SOURCE_GRAPH_INVALID', 'C20_FA_WORKER_SPAWN_FAILED', 'C20_FA_WORKER_TIMEOUT',
  'C20_FA_WORKER_PROTOCOL_INVALID', 'C20_FA_WORKER_UNSETTLED', 'C20_FA_OWNED_GROUP_UNSETTLED',
  'C20_FA_WORKER_FAILED', 'C20_FA_SOURCE_CHANGED', 'C20_FA_STAGED_DATASET_INVALID',
  'C20_FA_MEASUREMENT_SCOPE_INCOMPLETE', 'C20_FA_RESERVATION_MEASUREMENT_INVALID',
  'C20_FA_SOURCE_CUT_PORT_INVALID', 'C20_FA_SOURCE_REACQUISITION_FAILED',
  'C20_FA_WRITER_UNSETTLED', 'C20_FA_WRITER_PROTOCOL_INVALID', 'C20_FA_EXPECTED_FAILURE_MISSING',
  'C20_FA_POINT_INVALID', 'C20_FA_REPOSITORY_VERIFY_FAILED', 'C20_FA_STORAGE_FAULT_UNOBSERVED',
  'C20_FA_PRIOR_POINT_NOT_PRESERVED', 'C20_FA_SNAPSHOT_DELTA_INVALID',
  'C20_FA_SENTINEL_CHANGED', 'C20_FA_FIXTURE_CLOSE_FAILED', 'C20_FA_CLEANUP_FAILED',
  'C20_FA_RUNTIME_INPUT_CHANGED', 'C20_FA_ENGINE_IDENTITY_CHANGED',
  'C20_FA_MEASUREMENT_SCOPE_INVALID', 'C20_FA_MEASUREMENT_SCOPE_ACTIVE',
  'C20_FA_MEASUREMENT_SCOPE_RESTORE_FAILED', 'C20_FA_SCRATCH_SAMPLE_UNSAFE',
  'C20_FA_SCRATCH_SAMPLE_INVALID', 'C20_FA_SCRATCH_SAMPLE_ACTIVE',
  'C20_FA_SCRATCH_SAMPLE_INTERVAL_INVALID', 'C20_FA_PRIVATE_SNAPSHOT_MEASUREMENT_INVALID',
  'C20_FA_RESERVATION_PORT_INVALID', 'C20_FA_DEPENDENCY_INVALID',
  'C20_FA_REPORT_WRITE_FAILED', 'SOURCE_LEASE_BUSY', 'OPERATION_ABORTED',
  'SCRATCH_LIMIT_EXCEEDED', 'ERR_RESTIC_EXIT_NONZERO', 'ERR_RESTIC_REPO_LOCKED',
  'ERR_RESTIC_TIMEOUT', 'ERR_RESTIC_ABORTED', 'ERR_RESTIC_SPAWN', 'ERR_RESTIC_PROCESS_ERROR',
  'ERR_RESTIC_SIGNAL', 'ERR_RESTIC_REPO_NOT_FOUND', 'BACKUP_RECOVERY_ERROR',
  'CAPTURE_FAILED', 'QUOTA_EXCEEDED', 'C20_FA_INJECTED_STORAGE_FAILURE',
  'C20_FB_PROFILE_USAGE_INVALID', 'C20_FB_ENGINE_DIR_REQUIRED', 'C20_FB_ENGINE_DIR_INVALID',
  'C20_FB_NODE_PATH_INVALID', 'C20_FB_DEPENDENCY_INVALID', 'C20_FB_WORKER_SPAWN_FAILED',
  'C20_FB_WORKER_FAILED', 'C20_FB_SOURCE_GRAPH_INVALID', 'C20_FB_RUNTIME_INPUT_CHANGED',
  'C20_FB_ENGINE_IDENTITY_CHANGED', 'C20_FB_WORKER_PROTOCOL_INVALID', 'C20_FB_WORKER_TIMEOUT',
  'C20_FB_WORKER_UNSETTLED', 'C20_FB_OWNED_GROUP_UNSETTLED', 'C20_FB_FIXTURE_CLOSE_FAILED',
  'C20_FB_CLEANUP_FAILED', 'C20_FB_CAPTURE_FAILED', 'C20_FB_CAPTURE_PAIR_INVALID',
  'C20_FB_EXPECTATION_INVALID', 'C20_FB_SOURCE_CHANGED', 'C20_FB_SENTINEL_CHANGED',
  'C20_FB_MUTATION_INVALID', 'C20_FB_RECONSTRUCTION_FAILED', 'C20_FB_RECONSTRUCTION_MISMATCH',
  'C20_FB_EXPECTED_REFUSAL_MISSING', 'C20_FB_MISSING_APP_REFUSED', 'C20_FB_MISSING_MEDIA_REFUSED',
  'C20_FB_CROSSPAIR_REFUSED', 'C20_FB_TAG_DRIFT_REFUSED', 'C20_FB_MANIFEST_DRIFT_REFUSED',
  'C20_FB_CONTENT_CORRUPTION_REFUSED', 'C20_FB_CONTENT_OMISSION_REFUSED',
  'C20_FB_READBACK_FAILURE_REFUSED', 'C20_FB_RECONSTRUCTION_FAILURE_REFUSED',
  'C20_FB_INJECTED_READBACK_FAILURE', 'C20_FB_INJECTED_RECONSTRUCTION_FAILURE',
  'C20_FB_SOURCE_ACCESS_BLOCKED', 'C20_FB_SCENARIO_EVIDENCE_INVALID'
]);

const SOURCE_INPUTS = Object.freeze([
  'package.json', 'package-lock.json',
  'tests/profiles/blue-whale-c20-fa.profile.js',
  'tests/helpers/blue-whale-c20-fa-profile.js',
  'tests/helpers/blue-whale-c20-fa-capture.js',
  'tests/helpers/blue-whale-c20-fa-storage-fault.js',
  'tests/helpers/blue-whale-c20-fa-worker.js',
  'tests/helpers/blue-whale-c20-fa-meter.js',
  'tests/helpers/blue-whale-c20-fa-policy.js',
  'tests/helpers/blue-whale-c20-fa-supervisor.js',
  'tests/helpers/blue-whale-c20-fa-report.js',
  'tests/helpers/blue-whale-c20-fa-fixture.js',
  'tests/helpers/blue-whale-c20-fa-fixture-authority.js',
  'tests/helpers/blue-whale-c20-fa-fixture-verify.js',
  'tests/helpers/backup-recovery-installation.js',
  'tests/blue-whale-c20-fa-profile.test.js',
  'lib/source-lease.js', 'lib/source-session.js',
  'lib/services/backup-recovery.js', 'lib/backup-recovery/capture.js',
  'lib/backup-recovery/capture-phases.js', 'lib/backup-recovery/resources.js',
  'lib/backup-recovery/capture-values.js', 'lib/backup-recovery/descriptor.js',
  'lib/backup-selective-dataset.js', 'lib/backup-selective-baseline-capture.js',
  'lib/backup-observation-snapshot.js', 'lib/backup-sensor-authority-export.js',
  'lib/sensor-authority-store-v10.js', 'lib/sensor-logical-authority-export-maintenance.js',
  'lib/sensor-logical-authority-export-snapshot.js', 'lib/sensor-authority-dla/source-spec.js',
  'lib/sensor-authority-dla/codec.js', 'lib/sensor-authority-dla/export.js',
  'lib/sensor-authority-canonical.js', 'lib/sensor-logical-series-canonical.js',
  'lib/services/sensor-authority.js', 'lib/services/keeper-continuity.js',
  'scripts/sensor-authority-v10-offline-migration.js',
  'lib/backup-engine-restic.js', 'lib/backup-engine-restic-inspection.js'
]);

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeFailureCode(error) {
  let code;
  try { code = error && typeof error.code === 'string' ? error.code : null; }
  catch (_) { code = null; }
  return SAFE_FAILURE_CODES.has(code) ? code : 'C20_FA_WORKER_FAILED';
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function canonicalAbsolute(value, code) {
  if (typeof value !== 'string' || value.length === 0 || !path.isAbsolute(value) ||
      path.resolve(value) !== value || value.includes('\0')) throw fixedError(code);
  return value;
}

function isWritableByOthers(stat) {
  const mode = Number(stat.mode & 0o7777n);
  const stickyRoot = (mode & 0o1000) !== 0 && stat.uid === 0n;
  return (mode & 0o022) !== 0 && !stickyRoot;
}

function directoryIdentity(directory, { privateLeaf = false, code = 'C20_FA_FIXTURE_ROOT_INVALID' } = {}) {
  canonicalAbsolute(directory, code);
  const components = directory.split(path.sep).filter(Boolean);
  let current = path.parse(directory).root;
  let leafStat = null;
  for (let index = 0; index <= components.length; index++) {
    if (index > 0) current = path.join(current, components[index - 1]);
    let stat;
    try { stat = fs.lstatSync(current, { bigint: true }); }
    catch (_) { throw fixedError(code); }
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(current) !== current || isWritableByOthers(stat)) {
      throw fixedError(code);
    }
    leafStat = stat;
  }
  if (!leafStat || (privateLeaf && (leafStat.uid !== BigInt(process.getuid()) ||
      Number(leafStat.mode & 0o777n) !== 0o700))) throw fixedError(code);
  return Object.freeze({ path: directory, dev: String(leafStat.dev), ino: String(leafStat.ino),
    uid: String(leafStat.uid), mode: Number(leafStat.mode & 0o777n) });
}

function assertLinux() {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') throw fixedError('C20_FA_LINUX_REQUIRED');
}

function validateFixtureRoot(candidate) {
  assertLinux();
  const fixtureRoot = canonicalAbsolute(candidate, 'C20_FA_FIXTURE_ROOT_INVALID');
  const identity = directoryIdentity(fixtureRoot, { privateLeaf: true });
  let entries;
  try { entries = fs.readdirSync(fixtureRoot); }
  catch (_) { throw fixedError('C20_FA_FIXTURE_ROOT_INVALID'); }
  if (entries.length !== 0) throw fixedError('C20_FA_FIXTURE_ROOT_NOT_EMPTY');
  return Object.freeze({ path: fixtureRoot, identity });
}

function validateRunRoot(candidate, fixtureRoot) {
  const parent = canonicalAbsolute(fixtureRoot, 'C20_FA_RUN_ROOT_INVALID');
  const runRoot = canonicalAbsolute(candidate, 'C20_FA_RUN_ROOT_INVALID');
  if (path.dirname(runRoot) !== parent || !/^run-[0-9a-f]{16}$/.test(path.basename(runRoot))) {
    throw fixedError('C20_FA_RUN_ROOT_INVALID');
  }
  const identity = directoryIdentity(runRoot, { privateLeaf: true, code: 'C20_FA_RUN_ROOT_INVALID' });
  directoryIdentity(parent, { privateLeaf: true, code: 'C20_FA_FIXTURE_ROOT_INVALID' });
  return Object.freeze({ path: runRoot, identity });
}

function createRunRoot(fixtureRoot) {
  const root = validateFixtureRootForAllocation(fixtureRoot);
  const runRoot = path.join(root.path, `run-${crypto.randomBytes(8).toString('hex')}`);
  try {
    fs.mkdirSync(runRoot, { mode: 0o700 });
    fs.chmodSync(runRoot, 0o700);
  } catch (_) { throw fixedError('C20_FA_RUN_ROOT_CREATE_FAILED'); }
  const identity = directoryIdentity(runRoot, { privateLeaf: true, code: 'C20_FA_RUN_ROOT_INVALID' });
  return Object.freeze({ ...identity, runToken: path.basename(runRoot) });
}

function validateFixtureRootForAllocation(candidate) {
  assertLinux();
  const fixtureRoot = canonicalAbsolute(candidate, 'C20_FA_FIXTURE_ROOT_INVALID');
  const identity = directoryIdentity(fixtureRoot, { privateLeaf: true });
  if (fs.readdirSync(fixtureRoot).length !== 0) throw fixedError('C20_FA_FIXTURE_ROOT_NOT_EMPTY');
  return { path: fixtureRoot, identity };
}

function removeOwnedRunRoot(fixtureRoot, runRootIdentity) {
  const parent = canonicalAbsolute(fixtureRoot, 'C20_FA_RUN_ROOT_INVALID');
  const runRoot = path.join(parent, runRootIdentity.runToken || '');
  const validated = validateRunRoot(runRoot, parent);
  if (validated.identity.dev !== runRootIdentity.dev || validated.identity.ino !== runRootIdentity.ino) {
    throw fixedError('C20_FA_RUN_ROOT_INVALID');
  }
  fs.rmSync(runRoot, { recursive: true, force: false });
  return true;
}

function checkedFileHash(filePath, { maxBytes = Number.MAX_SAFE_INTEGER, code = 'C20_FA_SOURCE_GRAPH_INVALID' } = {}) {
  let before;
  let fd;
  let digest;
  try {
    before = fs.lstatSync(filePath, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n ||
        before.size < 0n || before.size > BigInt(maxBytes) || fs.realpathSync(filePath) !== filePath) {
      throw fixedError(code);
    }
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size !== before.size || opened.nlink !== 1n) throw fixedError(code);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(128 * 1024);
    let position = 0;
    while (position < Number(opened.size)) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(opened.size) - position), position);
      if (read < 1) throw fixedError(code);
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    digest = hash.digest('hex');
    const after = fs.lstatSync(filePath, { bigint: true });
    if (after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || fs.realpathSync(filePath) !== filePath) throw fixedError(code);
  } catch (error) {
    if (error?.code === code) throw error;
    throw fixedError(code);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { throw fixedError(code); }
    }
  }
  return Object.freeze({ sha256: digest, sizeBytes: Number(before.size) });
}

function validateEngineDirectory(candidate) {
  assertLinux();
  const engineDir = canonicalAbsolute(candidate, 'C20_FA_ENGINE_DIR_INVALID');
  directoryIdentity(engineDir, { code: 'C20_FA_ENGINE_DIR_INVALID' });
  const binaryPath = path.join(engineDir, 'restic');
  let stat;
  try { stat = fs.lstatSync(binaryPath, { bigint: true }); }
  catch (_) { throw fixedError('C20_FA_ENGINE_BINARY_INVALID'); }
  const mode = Number(stat.mode & 0o777n);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) ||
      (mode & 0o111) === 0 || (mode & 0o022) !== 0 || stat.size < 1n || stat.size > BigInt(MAX_ENGINE_BYTES) ||
      fs.realpathSync(binaryPath) !== binaryPath) throw fixedError('C20_FA_ENGINE_BINARY_INVALID');
  const binary = checkedFileHash(binaryPath, { maxBytes: MAX_ENGINE_BYTES, code: 'C20_FA_ENGINE_BINARY_INVALID' });
  if (binary.sha256 !== RESTIC_PINNED_SHA256) throw fixedError('C20_FA_ENGINE_HASH_MISMATCH');
  const versionResult = spawnSync(binaryPath, ['version'], {
    cwd: PROJECT_ROOT,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'Etc/UTC' },
    encoding: 'utf8', timeout: 5000, maxBuffer: 8192, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const versionLine = typeof versionResult.stdout === 'string' ? versionResult.stdout.split(/\r?\n/, 1)[0] : '';
  if (versionResult.error || versionResult.status !== 0 || versionResult.signal ||
      !new RegExp(`^restic ${RESTIC_VERSION.replaceAll('.', '\\.')}(?:\\s|$)`).test(versionLine)) {
    throw fixedError('C20_FA_ENGINE_VERSION_INVALID');
  }
  const after = checkedFileHash(binaryPath, { maxBytes: MAX_ENGINE_BYTES, code: 'C20_FA_ENGINE_BINARY_INVALID' });
  if (after.sha256 !== binary.sha256 || after.sizeBytes !== binary.sizeBytes) throw fixedError('C20_FA_ENGINE_BINARY_INVALID');
  return Object.freeze({ binaryPath, binarySha256: binary.sha256, version: RESTIC_VERSION,
    sizeBytes: binary.sizeBytes, mode, ownerUid: String(stat.uid), pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic' });
}

function validateNodePath(candidate) {
  if (candidate === undefined || candidate === '') return Object.freeze([]);
  if (typeof candidate !== 'string') throw fixedError('C20_FA_NODE_PATH_INVALID');
  const entries = candidate.split(path.delimiter);
  if (entries.some(entry => !entry || !path.isAbsolute(entry) || path.resolve(entry) !== entry)) {
    throw fixedError('C20_FA_NODE_PATH_INVALID');
  }
  try { entries.forEach(entry => directoryIdentity(entry, { code: 'C20_FA_NODE_PATH_INVALID' })); }
  catch (_) { throw fixedError('C20_FA_NODE_PATH_INVALID'); }
  return Object.freeze(entries.map((entry, index) => ({ index, pathSha256: sha256(Buffer.from(entry)) })));
}

function logicalModulePath(filePath) {
  let resolved;
  try { resolved = fs.realpathSync(filePath); }
  catch (_) { throw fixedError('C20_FA_SOURCE_GRAPH_INVALID'); }
  const local = path.relative(PROJECT_ROOT, resolved);
  if (local !== '' && local !== '..' && !local.startsWith(`..${path.sep}`) && !path.isAbsolute(local)) {
    return local.split(path.sep).join('/');
  }
  let current = path.dirname(resolved);
  while (path.dirname(current) !== current) {
    const packageFile = path.join(current, 'package.json');
    try {
      const metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
      if (typeof metadata.name === 'string' && typeof metadata.version === 'string') {
        const relative = path.relative(current, resolved).split(path.sep).join('/');
        if (relative.startsWith('../') || path.isAbsolute(relative)) throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
        return `${metadata.name}@${metadata.version}/${relative}`;
      }
    } catch (error) {
      if (error?.code === 'C20_FA_SOURCE_GRAPH_INVALID') throw error;
    }
    current = path.dirname(current);
  }
  throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
}

function resolveNativeSqliteBinding() {
  let entry;
  let packageRoot = null;
  try { entry = fs.realpathSync(require.resolve('better-sqlite3')); }
  catch (_) { throw fixedError('C20_FA_DEPENDENCY_INVALID'); }
  for (let current = path.dirname(entry); path.dirname(current) !== current; current = path.dirname(current)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(current, 'package.json'), 'utf8'));
      if (metadata.name === 'better-sqlite3') { packageRoot = current; break; }
    } catch (_) {}
  }
  if (!packageRoot) throw fixedError('C20_FA_DEPENDENCY_INVALID');
  let nativePath;
  try {
    const nativeCache = createRequire(entry).cache;
    const candidates = [...Object.values(require.cache), ...Object.values(nativeCache)].map(module => module?.filename)
      .filter(file => typeof file === 'string' && path.basename(file) === 'better_sqlite3.node')
      .map(file => fs.realpathSync(file)).filter(file => {
        const relative = path.relative(packageRoot, file);
        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      });
    const selected = [...new Set(candidates)];
    if (selected.length !== 1) throw fixedError('C20_FA_DEPENDENCY_INVALID');
    nativePath = selected[0];
  }
  catch (_) { throw fixedError('C20_FA_DEPENDENCY_INVALID'); }
  if (typeof nativePath !== 'string' || !path.isAbsolute(nativePath) || path.resolve(nativePath) !== nativePath ||
      path.basename(nativePath) !== 'better_sqlite3.node' || fs.realpathSync(nativePath) !== nativePath) {
    throw fixedError('C20_FA_DEPENDENCY_INVALID');
  }
  const identity = checkedFileHash(nativePath, { maxBytes: MAX_ENGINE_BYTES, code: 'C20_FA_DEPENDENCY_INVALID' });
  return Object.freeze({ path: nativePath, relativePath: logicalModulePath(nativePath),
    sha256: identity.sha256, sizeBytes: identity.sizeBytes, label: 'better-sqlite3 native binding' });
}

function sourceGraphFiles(cache, explicitPaths = SOURCE_INPUTS) {
  const files = new Set(explicitPaths.map(relative => path.join(PROJECT_ROOT, relative)));
  const sqliteEntry = fs.realpathSync(require.resolve('better-sqlite3'));
  const sqliteLoaded = Object.values(cache || {}).some(entry => {
    if (typeof entry?.filename !== 'string' || !path.isAbsolute(entry.filename)) return false;
    try { return fs.realpathSync(entry.filename) === sqliteEntry; }
    catch (_) { return false; }
  });
  if (sqliteLoaded) files.add(resolveNativeSqliteBinding().path);
  for (const entry of Object.values(cache || {})) {
    if (typeof entry?.filename === 'string' && path.isAbsolute(entry.filename)) files.add(entry.filename);
  }
  return Array.from(files);
}

function collectSourceGraph({ cache = require.cache, explicitPaths = SOURCE_INPUTS } = {}) {
  const records = [];
  const visited = new Set();
  try {
    for (const file of sourceGraphFiles(cache, explicitPaths)) {
      const record = checkedFileHash(file, { code: 'C20_FA_SOURCE_GRAPH_INVALID' });
      const relativePath = logicalModulePath(file);
      if (visited.has(relativePath)) continue;
      visited.add(relativePath);
      records.push({ relativePath, sha256: record.sha256, sizeBytes: record.sizeBytes });
    }
  } catch (_) { throw fixedError('C20_FA_SOURCE_GRAPH_INVALID'); }
  records.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  if (records.length > MAX_SOURCE_GRAPH_ENTRIES ||
      records.reduce((sum, record) => sum + record.sizeBytes, 0) > MAX_SOURCE_GRAPH_BYTES) {
    throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
  }
  const emptyLazyInputs = [];
  return Object.freeze({ schemaVersion: 1, complete: true, verifiedForExecution: false,
    entries: records, sha256: sha256(Buffer.from(JSON.stringify(records))), entryCount: records.length,
    preMeasurementSha256: null, postMeasurementSha256: null,
    lazyInputs: emptyLazyInputs, lazyInputCount: 0,
    lazyInputSha256: sha256(Buffer.from(JSON.stringify(emptyLazyInputs))),
    moduleLoadHashingOverheadMs: null, moduleLoadBound: null, failureCode: null });
}

function verifySourceGraphClosure(before, after) {
  const beforeEntries = new Map((before?.entries || []).map(entry => [entry.relativePath, entry]));
  const afterEntries = new Map((after?.entries || []).map(entry => [entry.relativePath, entry]));
  let verified = before?.complete === true && after?.complete === true && beforeEntries.size === afterEntries.size;
  for (const [relativePath, prior] of beforeEntries) {
    const current = afterEntries.get(relativePath);
    if (!current || current.sha256 !== prior.sha256 || current.sizeBytes !== prior.sizeBytes) verified = false;
  }
  const bindings = new Map();
  for (const entry of [...(before?.entries || []), ...(after?.entries || [])]) {
    bindings.set(`${entry.relativePath}\0${entry.sha256}`, entry);
  }
  const boundEntries = Array.from(bindings.values()).sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath) || left.sha256.localeCompare(right.sha256));
  if (boundEntries.length > MAX_SOURCE_GRAPH_ENTRIES * 2 ||
      boundEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0) > MAX_SOURCE_GRAPH_BYTES * 2) verified = false;
  const lazyInputs = [];
  return Object.freeze({ schemaVersion: 1, complete: true, verifiedForExecution: verified,
    entries: boundEntries, sha256: boundEntries.length ? sha256(Buffer.from(JSON.stringify(boundEntries))) : null,
    entryCount: boundEntries.length,
    preMeasurementSha256: before?.sha256 || null, postMeasurementSha256: after?.sha256 || null,
    lazyInputs, lazyInputCount: lazyInputs.length,
    lazyInputSha256: sha256(Buffer.from(JSON.stringify(lazyInputs))),
    moduleLoadHashingOverheadMs: null, moduleLoadBound: null,
    failureCode: verified ? null : 'C20_FA_SOURCE_GRAPH_INVALID' });
}

function runtimeMetadata({ nodePath = process.env.NODE_PATH } = {}) {
  assertLinux();
  const Database = require('better-sqlite3');
  const databaseProbe = new Database(':memory:');
  databaseProbe.close();
  const nodeExecutable = fs.realpathSync(process.execPath);
  const nodeHash = checkedFileHash(nodeExecutable, { maxBytes: Number.MAX_SAFE_INTEGER, code: 'C20_FA_SOURCE_GRAPH_INVALID' });
  const lockHash = checkedFileHash(path.join(PROJECT_ROOT, 'package-lock.json'), { code: 'C20_FA_SOURCE_GRAPH_INVALID' });
  const nativeSqliteBinding = resolveNativeSqliteBinding();
  const nodePathInputs = validateNodePath(nodePath);
  return Object.freeze({ platform: process.platform, architecture: process.arch, nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: nodeHash.sha256, nodeExecutableLabel: 'process.execPath (resolved; path omitted)',
    packageLockSha256: lockHash.sha256, nodePathInputCount: nodePathInputs.length,
    nodePathInputsSha256: sha256(Buffer.from(JSON.stringify(nodePathInputs))),
    nativeSqliteBinding: { label: nativeSqliteBinding.label, relativePath: nativeSqliteBinding.relativePath,
      sha256: nativeSqliteBinding.sha256, sizeBytes: nativeSqliteBinding.sizeBytes } });
}

module.exports = Object.freeze({ PROJECT_ROOT, RESTIC_PINNED_SHA256, RESTIC_VERSION, SAFE_FAILURE_CODES,
  SOURCE_INPUTS, MAX_SOURCE_GRAPH_ENTRIES, MAX_SOURCE_GRAPH_BYTES,
  fixedError, safeFailureCode, sha256, canonicalAbsolute, directoryIdentity,
  assertLinux, validateFixtureRoot, validateRunRoot, createRunRoot, removeOwnedRunRoot,
  checkedFileHash, validateEngineDirectory, validateNodePath, collectSourceGraph,
  resolveNativeSqliteBinding, verifySourceGraphClosure, runtimeMetadata });
