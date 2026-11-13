'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { validatePrivateDirectory, createCaseRoot, cleanupCaseRoot } = require('../helpers/backup-key-lifecycle-integration-fixtures');
const { decodeRecoveryCandidateSource } = require('../../lib/backup-recovery-artifact');

const TOTAL_PROFILE_MS = 180000;
const CHILD_TIMEOUT_MS = 45000;
const MAX_FRAME_BYTES = 8192;
const MAX_SOURCE_FILES = 512;
const MAX_SOURCE_CLOSURE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_MANIFEST_BYTES = 256 * 1024;
const MAX_CASE_SCAN_ENTRIES = MAX_SOURCE_FILES;
const MAX_CASE_SCAN_BYTES = MAX_SOURCE_CLOSURE_BYTES;
const REPORT_NAME = 'blue-whale-c07-owner-workflow-profile-report.json';
const WORKER_PATH = path.resolve(__dirname, '../helpers/backup-managed-owner-workflow-worker.js');
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SCAN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SOURCE_PATHS = Object.freeze([
  'routes/backup.js', 'routes/backup/helpers.js', 'routes/backup/managed-export.js',
  'lib/backup-managed-export-staging.js', 'lib/backup-key-file-publication.js',
  'lib/restore-job-operation.js', 'lib/restore-job-routes.js', 'lib/restore-job/serialization.js',
  'lib/services/backup-keys.js', 'routes/backup-keys.js', 'lib/backup-owner-auth.js',
  'lib/local-auth.js', 'lib/local-auth-store.js', 'routes/auth.js', 'lib/backup-recovery-artifact.js',
  'lib/backup-encrypted-zip.js', 'lib/restore-encrypted-dataset.js',
  'tests/backup-managed-key-export.test.js', 'tests/backup-managed-export-staging.test.js',
  'tests/backup-managed-export-route-guards.test.js',
  'tests/backup-managed-export-staging-primitives.test.js',
  'tests/backup-recovery-file-restore.test.js',
  'tests/backup-key-owner-workflow.test.js', 'tests/helpers/backup-managed-owner-test-harness.js',
  'tests/helpers/backup-managed-owner-workflow-worker.js', 'tests/helpers/backup-managed-owner-recovery.js',
  'tests/routes-backup-demo-fixtures.js',
  'tests/blue-whale-c07-profile-secret-scanner.test.js',
  'tests/profiles/blue-whale-c07-owner-workflow.profile.js'
]);
const REQUIRED_RUNTIME_SOURCES = Object.freeze([
  'lib/backup-managed-export-staging.js', 'routes/backup.js', 'routes/backup/helpers.js',
  'routes/backup/managed-export.js', 'lib/services/backup-keys.js', 'routes/backup-keys.js',
  'lib/backup-owner-auth.js', 'lib/local-auth.js', 'lib/local-auth-store.js', 'routes/auth.js',
  'tests/helpers/backup-managed-owner-test-harness.js', 'tests/helpers/backup-managed-owner-workflow-worker.js',
  'tests/helpers/backup-managed-owner-recovery.js', 'tests/routes-backup-demo-fixtures.js'
]);

function fixedError(code) { return Object.assign(new Error(code), { code }); }
function requireCondition(condition, code) { if (!condition) throw fixedError(code); }

function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== '--fixture-root' ||
      typeof argv[1] !== 'string' || argv[1].startsWith('--')) throw fixedError('C07_OWNER_PROFILE_ARGUMENTS_INVALID');
  return Object.freeze({ fixtureRoot: argv[1] });
}

function validateAdmission(parsed) {
  const fixtureRoot = validatePrivateDirectory(parsed.fixtureRoot);
  if (fs.readdirSync(fixtureRoot).length !== 0) throw fixedError('C07_OWNER_PROFILE_FIXTURE_ROOT_NOT_EMPTY');
  const reportRoot = validatePrivateDirectory(path.dirname(fixtureRoot));
  return Object.freeze({ fixtureRoot, reportRoot, reportPath: availableReportPath(reportRoot) });
}

function availableReportPath(directory) {
  const preferred = path.join(directory, REPORT_NAME);
  if (!fs.existsSync(preferred)) return preferred;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = path.join(directory, `blue-whale-c07-owner-workflow-profile-${crypto.randomBytes(8).toString('hex')}.json`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw fixedError('C07_OWNER_PROFILE_REPORT_NAMESPACE_EXHAUSTED');
}

function sourceHashes() {
  const result = {};
  for (const relative of SOURCE_PATHS) {
    const bytes = fs.readFileSync(path.resolve(PROJECT_ROOT, relative));
    result[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  return result;
}

function hashStableFile(file) {
  let fd;
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  try {
    const beforePath = fs.lstatSync(file);
    if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw fixedError('C07_OWNER_PROFILE_SOURCE_FILE_INVALID');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.dev !== beforePath.dev || before.ino !== beforePath.ino ||
        before.size !== beforePath.size) throw fixedError('C07_OWNER_PROFILE_SOURCE_FILE_INVALID');
    let offset = 0;
    while (offset < before.size) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, before.size - offset), offset);
      if (!Number.isInteger(count) || count <= 0 || count > before.size - offset) {
        throw fixedError('C07_OWNER_PROFILE_SOURCE_FILE_INVALID');
      }
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
    const after = fs.fstatSync(fd);
    const afterPath = fs.lstatSync(file);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        afterPath.dev !== before.dev || afterPath.ino !== before.ino || afterPath.size !== before.size) {
      throw fixedError('C07_OWNER_PROFILE_SOURCE_FILE_CHANGED');
    }
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
    return { sha256: hash.digest('hex'), size: before.size };
  } finally {
    chunk.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      fs.closeSync(closing);
    }
  }
}

function nativeIdentity() {
  const sqliteEntry = require.resolve('better-sqlite3');
  const sqliteRoot = path.dirname(path.dirname(sqliteEntry));
  const sqlitePackage = JSON.parse(fs.readFileSync(path.join(sqliteRoot, 'package.json'), 'utf8'));
  const sqliteBinding = path.join(sqliteRoot, 'build', 'Release', 'better_sqlite3.node');
  const zipPackagePath = require.resolve('@zip.js/zip.js/package.json');
  const zipRoot = path.dirname(zipPackagePath);
  const zipPackage = JSON.parse(fs.readFileSync(zipPackagePath, 'utf8'));
  const zipNative = path.join(zipRoot, 'index-native.cjs');
  const jestPath = require.resolve('jest/package.json');
  const jest = JSON.parse(fs.readFileSync(jestPath, 'utf8'));
  const hashFile = file => hashStableFile(file).sha256;
  const nodeBinary = hashStableFile(process.execPath);
  if (zipPackage.version !== '2.23.0' || !fs.statSync(sqliteBinding).isFile() || !fs.statSync(zipNative).isFile()) {
    throw fixedError('C07_OWNER_PROFILE_PINNED_TOOL_IDENTITY_INVALID');
  }
  return Object.freeze({ nodeVersion: process.version, nodeAbi: process.versions.modules,
    nodePlatform: process.platform, nodeArch: process.arch, nodeExecutableSha256: nodeBinary.sha256,
    nodeExecutableBytes: nodeBinary.size, jestVersion: jest.version,
    betterSqliteVersion: sqlitePackage.version, betterSqliteNativeSha256: hashFile(sqliteBinding),
    zipVersion: zipPackage.version, zipNativeSha256: hashFile(zipNative) });
}

function checkDeadline(ctx) {
  if (performance.now() >= ctx.deadline) throw fixedError('C07_OWNER_PROFILE_TOTAL_TIMEOUT');
}

function readSourceClosure(ctx, caseRoot, leaf, command) {
  if (typeof leaf !== 'string' || path.basename(leaf) !== leaf ||
      !/^profile-source-closure-[a-z0-9-]+-\d+\.json$/.test(leaf)) {
    throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID');
  }
  const file = path.join(caseRoot, leaf);
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size > MAX_SOURCE_MANIFEST_BYTES) {
    throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID');
  }
  const bytes = fs.readFileSync(file);
  const after = fs.lstatSync(file);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    bytes.fill(0);
    throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_CHANGED');
  }
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); }
  catch (_) { bytes.fill(0); throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID'); }
  bytes.fill(0);
  if (!manifest || manifest.version !== 1 || manifest.command !== command ||
      manifest.runtime?.nodeVersion !== ctx.toolIdentity.nodeVersion || manifest.runtime?.nodeAbi !== ctx.toolIdentity.nodeAbi ||
      manifest.runtime?.platform !== ctx.toolIdentity.nodePlatform || manifest.runtime?.arch !== ctx.toolIdentity.nodeArch ||
      !manifest.sourceClosure || !Number.isSafeInteger(manifest.sourceClosure.fileCount) ||
      manifest.sourceClosure.fileCount !== manifest.sourceClosure.files?.length ||
      manifest.sourceClosure.fileCount < 1 || manifest.sourceClosure.fileCount > MAX_SOURCE_FILES ||
      !Array.isArray(manifest.sourceClosure.files) || !/^[0-9a-f]{64}$/.test(manifest.sourceClosure.sha256 || '')) {
    throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID');
  }
  for (const entry of manifest.sourceClosure.files) {
    if (!entry || typeof entry.path !== 'string' || path.isAbsolute(entry.path) ||
        entry.path.split(/[\\/]/).includes('..') || !entry.path.endsWith('.js') ||
        entry.path.includes('node_modules') || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
        !/^[0-9a-f]{64}$/.test(entry.sha256 || '')) throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID');
    const resolved = path.resolve(PROJECT_ROOT, entry.path);
    if (!resolved.startsWith(`${PROJECT_ROOT}${path.sep}`)) throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INVALID');
    const actual = hashStableFile(resolved);
    if (actual.size !== entry.bytes || actual.sha256 !== entry.sha256) {
      throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_CHANGED');
    }
    const previous = ctx.runtimeSources.get(entry.path);
    if (previous && previous !== entry.sha256) throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_CHANGED');
    ctx.runtimeSources.set(entry.path, entry.sha256);
  }
  return manifest.sourceClosure;
}

function runWorker(ctx, command, caseRoot, extras = {}) {
  checkDeadline(ctx);
  validatePrivateDirectory(caseRoot);
  const args = [WORKER_PATH, command, caseRoot, ...(extras.installRoot ? [extras.installRoot] : []),
    ...(extras.handoffRoot ? [extras.handoffRoot] : [])];
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    NODE_PATH: process.env.NODE_PATH || '',
    HOME: caseRoot,
    TMPDIR: caseRoot,
    C07_OWNER_CASE_ROOT: caseRoot,
    C07_OWNER_COMMAND: command
  };
  let child;
  try {
    child = spawnSync(process.execPath, args, { cwd: PROJECT_ROOT, env, encoding: 'utf8',
      timeout: Math.min(CHILD_TIMEOUT_MS, Math.max(1000, Math.floor(ctx.deadline - performance.now()))),
      maxBuffer: MAX_FRAME_BYTES, shell: false, windowsHide: true });
  } catch { throw fixedError('C07_OWNER_PROFILE_SPAWN_FAILED'); }
  if (child.error || child.signal !== null || child.status === null || typeof child.stdout !== 'string' ||
      Buffer.byteLength(child.stdout, 'utf8') > MAX_FRAME_BYTES || child.stderr !== '') {
    throw fixedError(child.error?.code === 'ETIMEDOUT' ? 'C07_OWNER_PROFILE_CHILD_TIMEOUT' : 'C07_OWNER_PROFILE_CHILD_FAILED');
  }
  let frame;
  try { frame = JSON.parse(child.stdout); }
  catch { throw fixedError('C07_OWNER_PROFILE_CHILD_FRAME_INVALID'); }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.ok !== true) {
    const code = typeof frame?.code === 'string' && /^(?:C07_OWNER_|BACKUP_KEY_|C07[BC]_)[A-Z0-9_]+$/.test(frame.code)
      ? frame.code : 'C07_OWNER_PROFILE_CHILD_FAILED';
    throw fixedError(code);
  }
  if (frame.nodeVersion !== ctx.toolIdentity.nodeVersion || frame.nodeAbi !== ctx.toolIdentity.nodeAbi) {
    throw fixedError('C07_OWNER_PROFILE_CHILD_RUNTIME_MISMATCH');
  }
  if (child.status !== 0) throw fixedError('C07_OWNER_PROFILE_CHILD_EXIT_MISMATCH');
  const sourceClosure = readSourceClosure(ctx, caseRoot, frame.sourceClosureLeaf, command);
  checkDeadline(ctx);
  return Object.freeze({ command, frame, stdoutBytes: Buffer.byteLength(child.stdout, 'utf8'),
    stdout: child.stdout, exitCode: child.status, signal: child.signal, sourceClosure });
}

function runCrashWorker(ctx, command, caseRoot) {
  checkDeadline(ctx);
  validatePrivateDirectory(caseRoot);
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', NODE_PATH: process.env.NODE_PATH || '',
    HOME: caseRoot, TMPDIR: caseRoot, C07_OWNER_CASE_ROOT: caseRoot, C07_OWNER_COMMAND: command };
  let child;
  try {
    child = spawnSync(process.execPath, [WORKER_PATH, command, caseRoot], { cwd: PROJECT_ROOT, env,
      encoding: 'utf8', timeout: Math.min(CHILD_TIMEOUT_MS,
        Math.max(1000, Math.floor(ctx.deadline - performance.now()))), maxBuffer: MAX_FRAME_BYTES,
      shell: false, windowsHide: true });
  } catch { throw fixedError('C07_OWNER_PROFILE_SPAWN_FAILED'); }
  if (child.error || child.signal !== 'SIGKILL' || child.status !== null || typeof child.stdout !== 'string' ||
      Buffer.byteLength(child.stdout, 'utf8') > MAX_FRAME_BYTES || child.stderr !== '') {
    throw fixedError(child.error?.code === 'ETIMEDOUT'
      ? 'C07_OWNER_PROFILE_CHILD_TIMEOUT' : 'C07_OWNER_PROFILE_CRASH_BARRIER_INVALID');
  }
  let frame;
  try { frame = JSON.parse(child.stdout); }
  catch { throw fixedError('C07_OWNER_PROFILE_CRASH_FRAME_INVALID'); }
  if (!frame || frame.ok !== true || frame.barrier !== 'managed-archive-produced-before-accounting') {
    throw fixedError('C07_OWNER_PROFILE_CRASH_BARRIER_INVALID');
  }
  if (frame.nodeVersion !== ctx.toolIdentity.nodeVersion || frame.nodeAbi !== ctx.toolIdentity.nodeAbi) {
    throw fixedError('C07_OWNER_PROFILE_CHILD_RUNTIME_MISMATCH');
  }
  const sourceClosure = readSourceClosure(ctx, caseRoot, frame.sourceClosureLeaf, command);
  checkDeadline(ctx);
  return Object.freeze({ command, frame, signal: child.signal, sourceClosure });
}

function copyPrivate(source, destination) {
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.nlink !== 1) {
    throw fixedError('C07_OWNER_PROFILE_SOURCE_FILE_INVALID');
  }
  fs.writeFileSync(destination, fs.readFileSync(source), { flag: 'wx', mode: 0o600 });
}

function readFreshFailureEvidence(caseRoot, expectedCode) {
  const file = path.join(caseRoot, 'fresh-failure-evidence.json');
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw fixedError('C07_OWNER_PROFILE_FAILURE_EVIDENCE_INVALID');
    const destinations = fs.readdirSync(caseRoot).filter(name => name.startsWith('c07-owner-fresh-'));
    if (destinations.length) throw fixedError('C07_OWNER_PROFILE_FAILURE_DESTINATION_UNRECORDED');
    return Object.freeze({ code: expectedCode, destinationPreserved: false,
      nativeAuthStatePresent: false, noDestinationOpened: true });
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 4096) {
    throw fixedError('C07_OWNER_PROFILE_FAILURE_EVIDENCE_INVALID');
  }
  const evidence = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (evidence.version !== 1 || evidence.code !== expectedCode || evidence.cleanupComplete !== false ||
      typeof evidence.resourcesClosed !== 'boolean' ||
      evidence.destinationPreserved !== true || typeof evidence.destinationRelative !== 'string' ||
      path.isAbsolute(evidence.destinationRelative) || evidence.destinationRelative.split(/[\\/]/).includes('..')) {
    throw fixedError('C07_OWNER_PROFILE_FAILURE_EVIDENCE_INVALID');
  }
  const destination = path.resolve(caseRoot, evidence.destinationRelative);
  if (!destination.startsWith(`${path.resolve(caseRoot)}${path.sep}`)) {
    throw fixedError('C07_OWNER_PROFILE_FAILURE_EVIDENCE_INVALID');
  }
  const destinationStat = fs.lstatSync(destination);
  if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() ||
      destinationStat.uid !== process.getuid() || (destinationStat.mode & 0o777) !== 0o700) {
    throw fixedError('C07_OWNER_PROFILE_FAILURE_DESTINATION_NOT_RETAINED');
  }
  if (evidence.nativeAuthStatePresent) {
    const authStat = fs.lstatSync(path.join(destination, 'notes', 'auth', 'local-auth.json'));
    if (!authStat.isFile() || authStat.isSymbolicLink() || authStat.uid !== process.getuid() ||
        (authStat.mode & 0o777) !== 0o600 || authStat.nlink !== 1) {
      throw fixedError('C07_OWNER_PROFILE_FAILURE_AUTH_STATE_INVALID');
    }
  }
  return Object.freeze({ phase: evidence.phase, code: evidence.code,
    destinationPreserved: true, nativeAuthStatePresent: evidence.nativeAuthStatePresent === true,
    managedKeyRootPresent: evidence.managedKeyRootPresent === true,
    lifecycleRootPresent: evidence.lifecycleRootPresent === true });
}

function makeTransfer(caseRoot, expectedFile, sourceHandoff, archiveName, recoveryName) {
  const handoffRoot = path.join(caseRoot, 'handoff');
  fs.mkdirSync(handoffRoot, { mode: 0o700 });
  copyPrivate(path.join(sourceHandoff, archiveName), path.join(handoffRoot, 'archive.zip'));
  copyPrivate(path.join(sourceHandoff, recoveryName), path.join(handoffRoot, 'recovery.json'));
  copyPrivate(expectedFile, path.join(caseRoot, 'expected-owner-restore.json'));
  if (fs.readdirSync(handoffRoot).sort().join(',') !== 'archive.zip,recovery.json') {
    throw fixedError('C07_OWNER_PROFILE_HANDOFF_NOT_MINIMAL');
  }
  return handoffRoot;
}

function recoveryMaterialBytes(file) {
  const bytes = fs.readFileSync(file);
  let handle;
  try {
    handle = decodeRecoveryCandidateSource(Buffer.from(bytes));
    return Object.freeze({ material: Buffer.from(handle.material), keyId: handle.keyId, exportId: handle.exportId });
  } finally {
    handle?.release();
    bytes.fill(0);
  }
}

function safeScanDirectory(root, components) {
  let directory = root;
  for (const component of components) {
    if (typeof component !== 'string' || component.length === 0 || path.basename(component) !== component ||
        component === '.' || component === '..') throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
    directory = path.join(directory, component);
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch { throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID'); }
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o022) !== 0 || fs.realpathSync(directory) !== directory) {
      throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
    }
  }
  return directory;
}

function validatePrivateScanFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch { throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1 ||
      !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > MAX_CASE_SCAN_BYTES) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  return stat;
}

function validateSecretScanOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  const keys = Reflect.ownKeys(options);
  if (keys.some(key => typeof key !== 'string' || !['installLeaf', 'keyIds', 'recoveryExportIds', 'custody'].includes(key))) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  const ids = field => {
    const values = options[field] === undefined ? [] : options[field];
    if (!Array.isArray(values) || values.length > 2 || values.some(value =>
      typeof value !== 'string' || !SCAN_UUID.test(value)) || new Set(values).size !== values.length) {
      throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
    }
    return values;
  };
  const keyIds = ids('keyIds');
  const recoveryExportIds = ids('recoveryExportIds');
  const installLeaf = options.installLeaf;
  if (installLeaf !== undefined && (typeof installLeaf !== 'string' || installLeaf.length > 160 ||
      !/^c07-owner-[A-Za-z0-9_-]+$/.test(installLeaf))) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  if ((keyIds.length || recoveryExportIds.length) && installLeaf === undefined) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  if (options.custody !== undefined && !['owner', 'transfer'].includes(options.custody)) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  return Object.freeze({ installLeaf, keyIds, recoveryExportIds, custody: options.custody });
}

function validateGeneratedInstall(caseRoot, installLeaf) {
  const installRoot = safeScanDirectory(caseRoot, [installLeaf]);
  const workflowFile = path.join(installRoot, 'owner-workflow.json');
  validatePrivateScanFile(workflowFile);
  const bytes = fs.readFileSync(workflowFile);
  let workflow;
  try { workflow = JSON.parse(bytes.toString('utf8')); }
  catch { throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID'); }
  finally { bytes.fill(0); }
  if (!workflow || workflow.version !== 1 || workflow.installLeaf !== installLeaf ||
      workflow.sourceNotesDir !== path.join(installRoot, 'notes')) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID');
  }
  return installRoot;
}

function authorizedSecretFiles(caseRoot, options) {
  const allowed = new Set();
  const authorization = validateSecretScanOptions(options);
  if (authorization.installLeaf !== undefined) {
    validateGeneratedInstall(caseRoot, authorization.installLeaf);
    if (authorization.keyIds.length) {
      const keyRoot = safeScanDirectory(caseRoot, [authorization.installLeaf, 'notes', 'auth', 'backup-keys']);
      for (const keyId of authorization.keyIds) {
        const file = path.join(keyRoot, `${keyId}.key`);
        validatePrivateScanFile(file);
        allowed.add(file);
      }
    }
    if (authorization.recoveryExportIds.length) {
      const deliveryRoot = safeScanDirectory(caseRoot, [authorization.installLeaf, 'recovery-delivery']);
      for (const exportId of authorization.recoveryExportIds) {
        const file = path.join(deliveryRoot, `${exportId}.recovery.key`);
        validatePrivateScanFile(file);
        allowed.add(file);
      }
    }
  }
  if (authorization.custody === 'owner') {
    const handoffRoot = safeScanDirectory(caseRoot, ['owner-handoff']);
    for (const name of ['recovery-k1.json', 'recovery-k2.json']) {
      const file = path.join(handoffRoot, name);
      validatePrivateScanFile(file);
      allowed.add(file);
    }
  } else if (authorization.custody === 'transfer') {
    const handoffRoot = safeScanDirectory(caseRoot, ['handoff']);
    const file = path.join(handoffRoot, 'recovery.json');
    validatePrivateScanFile(file);
    allowed.add(file);
  }
  return allowed;
}

function scanCaseForSecrets(caseRoot, materials, authorization = {}) {
  if (typeof caseRoot !== 'string' || !path.isAbsolute(caseRoot) || path.resolve(caseRoot) !== caseRoot ||
      !Array.isArray(materials) || materials.some(material => !Buffer.isBuffer(material) || material.length === 0)) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_ROOT_INVALID');
  }
  let rootStat;
  try { rootStat = fs.lstatSync(caseRoot); }
  catch { throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_ROOT_INVALID'); }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== process.getuid() ||
      (rootStat.mode & 0o777) !== 0o700 || fs.realpathSync(caseRoot) !== caseRoot) {
    throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_ROOT_INVALID');
  }
  const allowed = authorizedSecretFiles(caseRoot, authorization);
  const budget = { entries: 0, bytes: 0 };
  function walk(directory) {
    for (const name of fs.readdirSync(directory)) {
      if (++budget.entries > MAX_CASE_SCAN_ENTRIES) throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_LIMIT');
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw fixedError('C07_OWNER_PROFILE_SYMLINK_FOUND');
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) {
        if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
          throw fixedError('C07_OWNER_PROFILE_NONREGULAR_FILE_FOUND');
        }
        budget.bytes += stat.size;
        if (budget.bytes > MAX_CASE_SCAN_BYTES) throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_LIMIT');
        if (allowed.has(file)) {
          validatePrivateScanFile(file);
          continue;
        }
        const bytes = fs.readFileSync(file);
        budget.bytes += bytes.length - stat.size;
        if (budget.bytes > MAX_CASE_SCAN_BYTES) {
          bytes.fill(0);
          throw fixedError('C07_OWNER_PROFILE_SECRET_SCAN_LIMIT');
        }
        const found = materials.some(material => bytes.includes(material));
        bytes.fill(0);
        if (found) throw fixedError('C07_OWNER_PROFILE_SECRET_CANARY_FOUND');
      } else throw fixedError('C07_OWNER_PROFILE_NONREGULAR_FILE_FOUND');
    }
  }
  walk(caseRoot);
  return true;
}

function profileCode(error) {
  return typeof error?.code === 'string' && /^(?:C07_OWNER_|BACKUP_KEY_|C07[BC]_|RESTORE_)[A-Z0-9_]+$/.test(error.code)
    ? error.code : 'C07_OWNER_PROFILE_FAILED';
}

function assertNoCanary(bytes, materials) {
  const found = materials.some(material => bytes.includes(material));
  bytes.fill(0);
  if (found) throw fixedError('C07_OWNER_PROFILE_SECRET_CANARY_FOUND');
}

function recordCase(ctx, caseRoot, name, outcome) {
  ctx.cases.push({ caseId: path.basename(caseRoot), name, passed: true,
    exitCode: outcome.exitCode, frame: outcome.frame, ...(outcome.signal ? { signal: outcome.signal } : {}) });
}

function createWithheldRoot(reportRoot) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const root = path.join(reportRoot, `c07-owner-withheld-${crypto.randomBytes(8).toString('hex')}`);
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (error?.code === 'EEXIST') continue; throw fixedError('C07_OWNER_PROFILE_WITHHELD_ROOT_FAILED'); }
    fs.chmodSync(root, 0o700);
    return validatePrivateDirectory(root);
  }
  throw fixedError('C07_OWNER_PROFILE_WITHHELD_ROOT_FAILED');
}

function verifyRetainedFixtureChildren(fixtureRoot, retainedNames) {
  const actual = fs.readdirSync(fixtureRoot).sort();
  const expected = [...new Set(retainedNames)].sort();
  requireCondition(JSON.stringify(actual) === JSON.stringify(expected), 'C07_OWNER_PROFILE_FIXTURE_ROOT_CONTENTS_INVALID');
  for (const name of actual) validatePrivateDirectory(path.join(fixtureRoot, name));
}

function finalizeSourceEvidence(ctx) {
  const sourceSha256After = sourceHashes();
  if (JSON.stringify(ctx.sourceSha256) !== JSON.stringify(sourceSha256After)) {
    throw fixedError('C07_OWNER_PROFILE_SOURCE_CHANGED');
  }
  for (const [relative, expected] of ctx.runtimeSources) {
    const actual = hashStableFile(path.resolve(PROJECT_ROOT, relative)).sha256;
    if (actual !== expected) throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_CHANGED');
  }
  for (const relative of REQUIRED_RUNTIME_SOURCES) {
    if (!ctx.runtimeSources.has(relative)) throw fixedError('C07_OWNER_PROFILE_SOURCE_CLOSURE_INCOMPLETE');
  }
  const runtimeFiles = Object.fromEntries([...ctx.runtimeSources.entries()].sort(([left], [right]) => left.localeCompare(right)));
  const graphBytes = Buffer.from(Object.entries(runtimeFiles).map(([file, hash]) => `${file}\0${hash}`).join('\n'));
  const graphSha256 = crypto.createHash('sha256').update(graphBytes).digest('hex');
  graphBytes.fill(0);
  ctx.sourceSha256After = sourceSha256After;
  ctx.runtimeSourceClosure = Object.freeze({ fileCount: Object.keys(runtimeFiles).length,
    sha256: graphSha256, filesSha256: runtimeFiles });
  ctx.toolIdentityAfter = nativeIdentity();
  if (JSON.stringify(ctx.toolIdentity) !== JSON.stringify(ctx.toolIdentityAfter)) {
    throw fixedError('C07_OWNER_PROFILE_NATIVE_IDENTITY_CHANGED');
  }
}

function runRecordedWorker(ctx, name, command, caseRoot, extras = {}, continueOnFailure = false) {
  try {
    const outcome = runWorker(ctx, command, caseRoot, extras);
    ctx.cases.push({ caseId: path.basename(caseRoot), name, passed: true,
      exitCode: outcome.exitCode, frame: outcome.frame });
    return outcome;
  } catch (error) {
    const code = profileCode(error);
    ctx.cases.push({ caseId: path.basename(caseRoot), name, passed: false, code });
    ctx.failureCode ||= code;
    if (!continueOnFailure) throw error;
    return null;
  }
}

function buildReport(ctx, admission, success, failureCode) {
  return Object.freeze({ schemaVersion: 1, milestone: 'Blue Whale C07 Owner workflow generated HTTP/native profile',
    observedAt: new Date().toISOString(), constructionOnly: true, fullGate: false,
    productionActivated: false, liveKeysUsed: false, realCareDataUsed: false,
    toolIdentity: { before: ctx.toolIdentity, after: ctx.toolIdentityAfter || null },
    sourceSha256: { before: ctx.sourceSha256, after: ctx.sourceSha256After || null },
    runtimeSourceClosure: ctx.runtimeSourceClosure || null,
    cases: ctx.cases, caseCount: ctx.cases.length,
    acceptance: { P1: ctx.cases.some(item => item.name === 'setup-k1-k2' && item.passed),
      P2: ctx.cases.some(item => item.name === 'setup-k1-k2' && item.passed),
      P3: ctx.cases.some(item => item.name === 'restore-a-r1-after-loss' && item.passed),
      P4: ctx.cases.some(item => item.name === 'restore-b-r2' && item.passed) &&
        ctx.cases.some(item => item.name === 'wrong-a-r2' && item.passed),
      P5: ctx.cases.some(item => item.name === 'restart-k2' && item.passed && item.frame.replayCodes?.length >= 4 &&
        item.frame.changedRequestCodes?.length >= 4),
      P6: ctx.cases.some(item => item.name === 'lose-k2' && item.passed) &&
        ctx.cases.some(item => item.name === 'restore-a-r1-after-loss' && item.passed),
      R3: ctx.cases.some(item => item.name === 'restart-k1-managed-export-probe' && item.passed &&
        item.frame.downloaded === false) && ctx.cases.some(item => item.name === 'crash-after-archive-before-accounting' &&
        item.passed && item.signal === 'SIGKILL') &&
        ctx.cases.filter(item => item.name.startsWith('restart-crash-evidence-')).length === 2 &&
        ctx.cases.filter(item => item.name.startsWith('restart-crash-evidence-')).every(item => item.passed) },
    status: success ? 'PASS' : 'INCOMPLETE', failureCode,
    retainedCaseIds: ctx.retainedCaseIds,
    sourcePreservation: { originalRootWithheld: Boolean(ctx.withheldSourceCaseId),
      originalRootRetained: Boolean(ctx.withheldSourceCaseId && !ctx.withheldSourceCleaned),
      originalRootCleanedAfterSuccess: ctx.withheldSourceCleaned === true,
      originalRootPassedToFreshWorker: false, retainedFixtureCaseIds: ctx.retainedFixtureCaseIds },
    sourceClosureLimitations: ['loaded CommonJS JavaScript under the repository root plus explicit changed/acceptance files',
      'does not hash unexecuted repository modules, external JavaScript package source, the kernel, or the dynamic loader'],
    unqualified: ['physical power-loss durability', 'root/same-UID malicious mutation',
      'hardware or other platforms', 'live keys/providers/schedules', 'comprehensive memory zeroization'] });
}

async function runProfile(argv, options = {}) {
  const parsed = Array.isArray(argv) ? parseArgs(argv) : parseArgs(process.argv.slice(2));
  const admission = validateAdmission(parsed);
  const ctx = { deadline: performance.now() + (options.totalTimeoutMs || TOTAL_PROFILE_MS),
    cases: [], retainedCaseIds: [], retainedFixtureCaseIds: [], runtimeSources: new Map(), failureCode: null,
    toolIdentity: nativeIdentity(), sourceSha256: sourceHashes() };
  let originalCase, originalInstallRoot, withheldRoot, withheldSourcePath, crashCase;
  let sourceEvidenceComplete = false;
  const materials = [Buffer.from('generated-owner-password'), Buffer.from('generated-keeper-password'),
    Buffer.from('generated-demo-password')];
  let failureCode = null;
  let report;
  try {
    originalCase = createCaseRoot(admission.fixtureRoot, 'case-owner-original');
    const setup = runWorker(ctx, 'setup-k1', originalCase);
    recordCase(ctx, originalCase, 'setup-k1-k2', setup);
    originalInstallRoot = path.join(originalCase, setup.frame.installLeaf);
    const handoffRoot = path.join(originalCase, setup.frame.handoffLeaf);
    const firstRecovery = recoveryMaterialBytes(path.join(handoffRoot, 'recovery-k1.json'));
    materials.push(firstRecovery.material);
    assertNoCanary(Buffer.from(setup.stdout), materials);

    const firstRestart = runRecordedWorker(ctx, 'restart-k1', 'restart-audit', originalCase,
      { installRoot: originalInstallRoot }, true);
    if (firstRestart) assertNoCanary(Buffer.from(firstRestart.stdout), materials);

    const probe = runWorker(ctx, 'restart-export-probe', originalCase, { installRoot: originalInstallRoot });
    recordCase(ctx, originalCase, 'restart-k1-managed-export-probe', probe);
    assertNoCanary(Buffer.from(probe.stdout), materials);

    const rotated = runWorker(ctx, 'rotate-k2', originalCase, { installRoot: originalInstallRoot });
    const secondRecovery = recoveryMaterialBytes(path.join(handoffRoot, 'recovery-k2.json'));
    materials.push(secondRecovery.material);
    assertNoCanary(Buffer.from(rotated.stdout), materials);
    recordCase(ctx, originalCase, 'rotate-k2', rotated);

    const secondRestart = runRecordedWorker(ctx, 'restart-k2', 'restart-audit-k2', originalCase,
      { installRoot: originalInstallRoot }, true);
    if (secondRestart) assertNoCanary(Buffer.from(secondRestart.stdout), materials);

    const loss = runWorker(ctx, 'lose-k2', originalCase, { installRoot: originalInstallRoot });
    assertNoCanary(Buffer.from(loss.stdout), materials);
    recordCase(ctx, originalCase, 'lose-k2', loss);

    crashCase = createCaseRoot(admission.fixtureRoot, 'case-r3-crash');
    const crash = runCrashWorker(ctx, 'crash-export-after-archive', crashCase);
    ctx.cases.push({ caseId: path.basename(crashCase), name: 'crash-after-archive-before-accounting',
      passed: true, signal: crash.signal, frame: crash.frame });
    const crashInstallRoot = path.join(crashCase, crash.frame.installLeaf);
    const crashRecoveryPath = path.join(crashInstallRoot, 'recovery-delivery',
      '00000000-0000-4000-8000-000000001701.recovery.key');
    const crashRecovery = recoveryMaterialBytes(crashRecoveryPath);
    materials.push(crashRecovery.material);
    scanCaseForSecrets(crashCase, materials, { installLeaf: crash.frame.installLeaf,
      keyIds: [crashRecovery.keyId], recoveryExportIds: [crashRecovery.exportId] });
    for (const index of [1, 2]) {
      const audited = runWorker(ctx, 'audit-crash-staging', crashCase, { installRoot: crashInstallRoot });
      assertNoCanary(Buffer.from(audited.stdout), materials);
      ctx.cases.push({ caseId: path.basename(crashCase), name: `restart-crash-evidence-${index}`,
        passed: true, exitCode: audited.exitCode, frame: audited.frame });
    }
    ctx.retainedFixtureCaseIds.push(path.basename(crashCase));
    ctx.retainedCaseIds.push(path.basename(crashCase));

    const workflow = JSON.parse(fs.readFileSync(path.join(originalInstallRoot, 'owner-workflow.json'), 'utf8'));
    const expectedFile = path.join(originalCase, 'expected-owner-restore.json');
    const expectedStat = fs.lstatSync(expectedFile);
    if (!expectedStat.isFile() || expectedStat.isSymbolicLink() || expectedStat.uid !== process.getuid() ||
        (expectedStat.mode & 0o777) !== 0o600 || expectedStat.nlink !== 1) throw fixedError('C07_OWNER_PROFILE_EXPECTED_FILE_INVALID');
    const handoffSource = path.join(originalCase, workflow.handoffLeaf);
    scanCaseForSecrets(originalCase, materials, { installLeaf: workflow.installLeaf,
      keyIds: [workflow.k1.keyId, workflow.k2.keyId],
      recoveryExportIds: [workflow.k1.exportRequest.exportId, workflow.k2.exportRequest.exportId],
      custody: 'owner' });
    const freshCases = [
      { name: 'restore-a-r1-after-loss', command: 'fresh-restore', archive: workflow.k1.archiveName, recovery: workflow.k1.recoveryName },
      { name: 'restore-b-r2', command: 'fresh-restore', archive: workflow.k2.archiveName, recovery: workflow.k2.recoveryName },
      { name: 'wrong-a-r2', command: 'fresh-wrong-pair', archive: workflow.k1.archiveName, recovery: workflow.k2.recoveryName }
    ];
    const freshInputs = freshCases.map(item => {
      const freshCase = createCaseRoot(admission.fixtureRoot, `case-${item.name}`);
      try {
        const handoff = makeTransfer(freshCase, expectedFile, handoffSource, item.archive, item.recovery);
        return { ...item, caseRoot: freshCase, handoff };
      } catch (error) {
        ctx.retainedCaseIds.push(path.basename(freshCase));
        ctx.retainedFixtureCaseIds.push(path.basename(freshCase));
        throw error;
      }
    });
    const workerOutput = Buffer.from(ctx.cases.map(item => JSON.stringify(item.result || item.frame || {})).join('\n'));
    assertNoCanary(workerOutput, materials);
    workerOutput.fill(0);

    withheldRoot = createWithheldRoot(admission.reportRoot);
    withheldSourcePath = path.join(withheldRoot, path.basename(originalCase));
    const originalStat = fs.lstatSync(originalCase);
    if (!originalStat.isDirectory() || originalStat.isSymbolicLink() || originalStat.uid !== process.getuid() ||
        (originalStat.mode & 0o777) !== 0o700) throw fixedError('C07_OWNER_PROFILE_ORIGINAL_ROOT_INVALID');
    fs.renameSync(originalCase, withheldSourcePath);
    if (fs.existsSync(originalCase) || fs.existsSync(originalInstallRoot) || fs.existsSync(handoffSource)) {
      throw fixedError('C07_OWNER_PROFILE_ORIGINAL_PATH_REMAINS');
    }
    ctx.withheldSourceCaseId = path.basename(withheldSourcePath);
    ctx.retainedCaseIds.push(ctx.withheldSourceCaseId);
    originalCase = null;
    for (const item of freshInputs) {
      try {
        const outcome = runRecordedWorker(ctx, item.name, item.command, item.caseRoot,
          { handoffRoot: item.handoff }, true);
        if (!outcome) {
          const failed = ctx.cases[ctx.cases.length - 1];
          failed.failureEvidence = readFreshFailureEvidence(item.caseRoot, failed.code);
          scanCaseForSecrets(item.caseRoot, materials, { custody: 'transfer' });
          ctx.retainedCaseIds.push(path.basename(item.caseRoot));
          ctx.retainedFixtureCaseIds.push(path.basename(item.caseRoot));
          continue;
        }
        assertNoCanary(Buffer.from(outcome.stdout), materials);
        scanCaseForSecrets(item.caseRoot, materials, { custody: 'transfer' });
        cleanupCaseRoot(item.caseRoot, admission.fixtureRoot, true);
      } catch (error) {
        ctx.retainedCaseIds.push(path.basename(item.caseRoot));
        ctx.retainedFixtureCaseIds.push(path.basename(item.caseRoot));
        throw error;
      }
    }
    verifyRetainedFixtureChildren(admission.fixtureRoot, ctx.retainedFixtureCaseIds);
    finalizeSourceEvidence(ctx);
    sourceEvidenceComplete = true;
    if (ctx.failureCode) throw fixedError(ctx.failureCode);
    const withheldStat = fs.lstatSync(withheldSourcePath);
    if (!withheldStat.isDirectory() || withheldStat.isSymbolicLink() || withheldStat.uid !== process.getuid() ||
        (withheldStat.mode & 0o777) !== 0o700) throw fixedError('C07_OWNER_PROFILE_WITHHELD_ROOT_INVALID');
    fs.rmSync(withheldSourcePath, { recursive: true, force: false });
    fs.rmdirSync(withheldRoot);
    withheldRoot = null;
    ctx.withheldSourceCleaned = true;
    ctx.retainedCaseIds = ctx.retainedCaseIds.filter(item => item !== ctx.withheldSourceCaseId);
  } catch (error) {
    failureCode = profileCode(error);
    if (originalCase && fs.existsSync(originalCase)) {
      ctx.retainedCaseIds.push(path.basename(originalCase));
      ctx.retainedFixtureCaseIds.push(path.basename(originalCase));
    }
    if (crashCase && fs.existsSync(crashCase)) {
      ctx.retainedCaseIds.push(path.basename(crashCase));
      ctx.retainedFixtureCaseIds.push(path.basename(crashCase));
    }
  }
  for (const material of materials) material.fill(0);
  if (!sourceEvidenceComplete) {
    try { finalizeSourceEvidence(ctx); }
    catch (error) { failureCode ||= profileCode(error); }
  }
  ctx.retainedCaseIds = [...new Set(ctx.retainedCaseIds)];
  ctx.retainedFixtureCaseIds = [...new Set(ctx.retainedFixtureCaseIds)];
  report = buildReport(ctx, admission, failureCode === null, failureCode);
  try { fs.writeFileSync(admission.reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); }
  catch { return Object.freeze({ ok: false, code: 'C07_OWNER_PROFILE_REPORT_WRITE_FAILED', report: null }); }
  return Object.freeze({ ok: failureCode === null, code: failureCode, reportPath: admission.reportPath, report });
}

async function main(argv = process.argv.slice(2)) {
  try {
    const result = await runProfile(argv);
    if (result.ok) process.stdout.write(`C07_OWNER_PROFILE_REPORT ${path.basename(result.reportPath)}\n`);
    else { process.stderr.write(`C07_OWNER_PROFILE_FAILED ${result.code || 'C07_OWNER_PROFILE_FAILED'}\n`); process.exitCode = 1; }
  } catch (error) {
    process.stderr.write(`C07_OWNER_PROFILE_ADMISSION_FAILED ${profileCode(error)}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = Object.freeze({ TOTAL_PROFILE_MS, CHILD_TIMEOUT_MS, MAX_FRAME_BYTES, REPORT_NAME,
  WORKER_PATH, PROJECT_ROOT, SOURCE_PATHS, parseArgs, validateAdmission, availableReportPath,
  sourceHashes, nativeIdentity, runWorker, makeTransfer, recoveryMaterialBytes, scanCaseForSecrets,
  buildReport, runProfile, main });
