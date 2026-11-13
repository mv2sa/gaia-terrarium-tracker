'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { verifyEncryptedArchive, freshRestore } = require('./backup-managed-owner-recovery');
const {
  createProductionOwnerKeyService,
  mountProductionOwnerBackup,
  mountProductionOwnerKeysOnly,
  mountProductionOwnerRoutePair,
  verifyNativeOwnerAuthControls
} = require('./backup-managed-owner-test-harness');

const MODEL_ID = '00000000-0000-4000-8000-000000070001';
const FRESH_MODEL_ID = '00000000-0000-4000-8000-000000070002';
const OWNER_PASSWORD = 'generated-owner-password';
const KEY1_ID = '00000000-0000-4000-8000-000000000701';
const KEY2_ID = '00000000-0000-4000-8000-000000000702';
const EXPORT1_ID = '00000000-0000-4000-8000-000000001701';
const EXPORT2_ID = '00000000-0000-4000-8000-000000001702';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPS = Object.freeze({ initialize: '00000000-0000-4000-8000-000000002701',
  create1: '00000000-0000-4000-8000-000000002702', export1: '00000000-0000-4000-8000-000000002703',
  download1: '00000000-0000-4000-8000-000000002704', ack1: '00000000-0000-4000-8000-000000002705',
  activate1: '00000000-0000-4000-8000-000000002706', create2: '00000000-0000-4000-8000-000000002707',
  export2: '00000000-0000-4000-8000-000000002708', download2: '00000000-0000-4000-8000-000000002709',
  ack2: '00000000-0000-4000-8000-000000002710', activate2: '00000000-0000-4000-8000-000000002711',
  lose2: '00000000-0000-4000-8000-000000002712', restorePreview: '00000000-0000-4000-8000-000000002713',
  restoreApply: '00000000-0000-4000-8000-000000002714' });
const CONFIG_BYTES = Buffer.from('{"temperature":23.5,"fixture":"c07-owner-generated","canary":"keeper-safe-test-canary"}', 'utf8');
const REGISTRY = Object.freeze({ default_terrarium: 'habitat', terrariums: Object.freeze([
  Object.freeze({ id: 'habitat', name: 'Generated Habitat', role: 'animal', has_camera: false, has_sensors: false })
]) });
const COMMANDS = new Set(['setup-k1', 'restart-audit', 'restart-export-probe', 'rotate-k2', 'restart-audit-k2',
  'lose-k2', 'fresh-restore', 'fresh-wrong-pair', 'crash-export-after-archive', 'audit-crash-staging']);
const FIXED_NOW = 1_798_000_000_000;
const CODES = new Set(['BACKUP_KEY_AUTHORITY_REQUIRED', 'BACKUP_KEY_SELECTION_UNAVAILABLE', 'BACKUP_KEY_CONFIRMATION_REQUIRED',
  'BACKUP_KEY_CONFIRMATION_FAILED', 'C07C_RECOVERY_REQUIRED', 'C07C_REVISION_MISMATCH', 'C07C_INVALID_TRANSITION',
  'RESTORE_AUTHENTICATION_FAILED', 'BACKUP_EXPORT_FAILED', 'BACKUP_EXPORT_COMPLETION_UNCERTAIN']);
const SENSITIVE_CANARIES = new Set([OWNER_PASSWORD, 'generated-keeper-password', 'generated-demo-password']);

function fixedError(code) { return Object.assign(new Error(code), { code }); }
function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function exportStagingDir(notesDir) { return path.join(path.dirname(notesDir), 'backup-export-staging'); }
function safeFailureCode(error) {
  const code = error && typeof error === 'object' ? error.code : null;
  return typeof code === 'string' && (CODES.has(code) || /^C07_OWNER_[A-Z0-9_]+$/.test(code))
    ? code : 'C07_OWNER_WORKER_FAILED';
}

function containsRecoverySourceField(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => key === 'recoveryFile' || containsRecoverySourceField(child));
}

function installJestFunctionShim() {
  global.jest = { fn(implementation) {
    const calls = [];
    const mock = (...args) => { calls.push(args); return implementation?.(...args); };
    mock.mock = { calls };
    return mock;
  } };
}

function writePrivate(file, bytes) {
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
}

function loadedSourceClosure() {
  const projectRoot = path.resolve(__dirname, '../..');
  const prefix = `${projectRoot}${path.sep}`;
  const files = [];
  let totalBytes = 0;
  for (const file of Object.keys(require.cache).sort()) {
    if (!file.startsWith(prefix) || !file.endsWith('.js') || file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const relative = path.relative(projectRoot, file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) {
      throw fixedError('C07_OWNER_SOURCE_CLOSURE_INVALID');
    }
    totalBytes += stat.size;
    if (files.length >= 512 || totalBytes > 64 * 1024 * 1024) throw fixedError('C07_OWNER_SOURCE_CLOSURE_LIMIT');
    files.push({ path: relative, bytes: stat.size, sha256: digest(fs.readFileSync(file)) });
  }
  if (!files.length) throw fixedError('C07_OWNER_SOURCE_CLOSURE_EMPTY');
  const frame = Buffer.from(files.map(item => `${item.path}\0${item.bytes}\0${item.sha256}`).join('\n'));
  const sha256 = digest(frame);
  frame.fill(0);
  return Object.freeze({ fileCount: files.length, totalBytes, sha256, files });
}

function writeSourceClosure(caseRoot, command) {
  const sourceClosure = loadedSourceClosure();
  const leaf = `profile-source-closure-${command}-${process.pid}.json`;
  const runtime = { nodeVersion: process.version, nodeAbi: process.versions.modules,
    platform: process.platform, arch: process.arch };
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, command, runtime, sourceClosure })}\n`);
  if (bytes.length > 256 * 1024) throw fixedError('C07_OWNER_SOURCE_CLOSURE_LIMIT');
  writePrivate(path.join(caseRoot, leaf), bytes);
  bytes.fill(0);
  return leaf;
}

function writeWorkflow(installRoot, workflow) {
  const file = path.join(installRoot, 'owner-workflow.json');
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(workflow)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readWorkflow(installRoot) {
  return JSON.parse(fs.readFileSync(path.join(installRoot, 'owner-workflow.json'), 'utf8'));
}

function requireStatus(response, wanted, code) {
  if (response.status !== wanted) throw fixedError(code);
  return response.body;
}

function nativeCookieFromLogin(response) {
  const cookie = response.headers?.['set-cookie']?.[0]?.split(';')[0];
  if (response.status !== 200 || typeof cookie !== 'string' || !/^tt_session=[A-Za-z0-9_%._-]+$/.test(cookie)) {
    throw fixedError('C07_OWNER_NATIVE_LOGIN_FAILED');
  }
  SENSITIVE_CANARIES.add(cookie);
  return cookie;
}

function requestOperation(status, type, fields, opId = crypto.randomUUID()) {
  return { opId, expectedRevision: status.revision ?? 0, type, ...fields };
}

async function freshGrant(client, ownerHeaders, password, request) {
  const response = await client.post('/api/backup/keys/confirm').set(ownerHeaders).send({ request, password });
  const body = requireStatus(response, 200, 'BACKUP_KEY_CONFIRM_FAILED');
  if (typeof body.grant !== 'string' || body.grant.length < 1) throw fixedError('BACKUP_KEY_CONFIRM_GRANT_INVALID');
  return body.grant;
}

async function operate(client, ownerHeaders, password, request) {
  const grant = await freshGrant(client, ownerHeaders, password, request);
  const response = await client.post('/api/backup/keys/operations').set(ownerHeaders).send({ request, grant });
  if (response.status !== 200) {
    const code = response.body?.code;
    throw fixedError(typeof code === 'string' && /^(?:BACKUP_KEY_|C07[BC]_)[A-Z0-9_]+$/.test(code)
      ? code : 'BACKUP_KEY_OPERATION_FAILED');
  }
  return response.body;
}

async function readStatus(client, headers) {
  return requireStatus(await client.get('/api/backup/keys/status').set(headers), 200, 'BACKUP_KEY_STATUS_FAILED');
}

function rawParser(response, callback) {
  const chunks = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function downloadRecovery(client, headers, password, binding, exportId) {
  const status = await readStatus(client, headers);
  const request = { opId: crypto.randomUUID(), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding };
  const grant = await freshGrant(client, headers, password, request);
  const response = await client.post(`/api/backup/keys/exports/${exportId}/download`)
    .set(headers).buffer(true).parse(rawParser).send({ request, grant });
  if (response.status !== 200 || !Buffer.isBuffer(response.body) || response.body.length > 8 * 1024 ||
      response.headers['content-type'] !== 'application/json; charset=utf-8' ||
      !/attachment; filename="backup-recovery-key\.json"/.test(response.headers['content-disposition'] || '')) {
    throw fixedError('BACKUP_KEY_RECOVERY_DOWNLOAD_INVALID');
  }
  return response.body;
}

async function waitExport(client, headers, jobId) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const response = await client.get(`/api/backup/export/jobs/${jobId}`).set(headers);
    const job = response.body;
    if (response.status === 200 && ['ready', 'failed'].includes(job.status)) return job;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw fixedError('BACKUP_EXPORT_TIMEOUT');
}

async function downloadArchive(client, headers, jobId) {
  const response = await client.get(`/api/backup/export/jobs/${jobId}/download`)
    .set(headers).buffer(true).parse(rawParser);
  if (response.status !== 200 || !Buffer.isBuffer(response.body) || !response.body.length ||
      !/^[a-f0-9]{64}$/.test(response.headers['x-backup-sha256'] || '') ||
      digest(response.body) !== response.headers['x-backup-sha256']) throw fixedError('BACKUP_EXPORT_DOWNLOAD_INVALID');
  return { bytes: response.body, sha256: response.headers['x-backup-sha256'] };
}

function keySelection(status, keyId, modelId = MODEL_ID) {
  const key = status.keys.find(item => item.keyId === keyId);
  if (!key) throw fixedError('BACKUP_KEY_EXPECTED_IDENTITY_MISSING');
  return { mode: 'managed-key', modelId, keyId, fingerprint: key.fingerprint, expectedRevision: status.revision };
}

function privateTree(directory) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  const visit = parent => {
    for (const name of fs.readdirSync(parent).sort()) {
      const file = path.join(parent, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || stat.uid !== process.getuid()) throw fixedError('C07_OWNER_PRIVATE_ROOT_INVALID');
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600) {
        result.push({ path: path.relative(directory, file), sha256: digest(fs.readFileSync(file)), size: stat.size });
      } else throw fixedError('C07_OWNER_PRIVATE_FILE_INVALID');
    }
  };
  visit(directory);
  return result;
}

function treeSignature(value) { return digest(Buffer.from(JSON.stringify(value))); }

function ensureSourceFiles(fixtures) {
  fixtures.resetFixtures();
  fs.chmodSync(fixtures.testDir, 0o700);
  fs.rmSync(path.join(fixtures.notesDir, 'primary'), { recursive: true, force: true });
  fs.rmSync(path.join(fixtures.notesDir, 'camera-off'), { recursive: true, force: true });
  fs.mkdirSync(path.join(fixtures.notesDir, 'habitat'), { mode: 0o700 });
  fs.mkdirSync(path.join(fixtures.notesDir, 'auth'), { mode: 0o700 });
  const registryBytes = Buffer.from(`${JSON.stringify(REGISTRY, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(fixtures.notesDir, 'terrariums.json'), registryBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'), CONFIG_BYTES, { mode: 0o600 });
  return { registryBytes, configBytes: Buffer.from(CONFIG_BYTES) };
}

function createSourceFixture(prefix) {
  installJestFunctionShim();
  const { createRoutesBackupFixtures } = require('../routes-backup-demo-fixtures');
  const fixtures = createRoutesBackupFixtures(prefix);
  const expected = ensureSourceFiles(fixtures);
  return { fixtures, expected };
}

async function setupK1(caseRoot) {
  const { fixtures, expected } = createSourceFixture('c07-owner-k1-source');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  const expectedFreshRegistry = { ...fixtures.defaultRegistry,
    terrariums: [...fixtures.defaultRegistry.terrariums, ...REGISTRY.terrariums] };
  const expectedFreshRegistryBytes = Buffer.from(JSON.stringify(expectedFreshRegistry, null, 2), 'utf8');
  const expectedFreshBytes = { configBase64: expected.configBytes.toString('base64'),
    configSha256: digest(expected.configBytes), registryBase64: expectedFreshRegistryBytes.toString('base64'),
    registrySha256: digest(expectedFreshRegistryBytes) };
  writePrivate(path.join(caseRoot, 'expected-owner-restore.json'), Buffer.from(`${JSON.stringify(expectedFreshBytes)}\n`, 'utf8'));
  const backupKeyCalls = { selectExport: 0, withExportMaterial: 0 };
  let productionWriterCalls = 0;
  const mounted = mountProductionOwnerBackup(fixtures, { now: FIXED_NOW, backupKeyObservation: backupKeyCalls,
    backupOverrides: { crypto, createBackupArchiveToFile: async options => {
      productionWriterCalls++;
      return createBackupArchiveToFile(options);
    } } });
  const directory = {
    notesDir: fixtures.notesDir,
    keys: path.join(fixtures.notesDir, 'auth', 'backup-keys'),
    lifecycle: path.join(fixtures.notesDir, 'auth', 'backup-lifecycle'),
    authState: path.join(fixtures.notesDir, 'auth', 'local-auth.json'),
    delivery: mounted.deliveryRoot
  };
  const authControls = await verifyNativeOwnerAuthControls({ mounted, backupKeyCalls,
    productionWriterCalls: () => productionWriterCalls, modelId: MODEL_ID, keyId: KEY1_ID,
    keysRoot: directory.keys, lifecycleRoot: directory.lifecycle });
  const sessionHeaders = authControls.headers;
  const ownerCookie = nativeCookieFromLogin(authControls.ownerLogin);
  const noKeyExport = authControls.noKeyExport;

  const invalidInit = { opId: crypto.randomUUID(), expectedRevision: 0, type: 'INITIALIZE' };
  const badPassword = await mounted.client.post('/api/backup/keys/confirm').set(sessionHeaders)
    .send({ request: invalidInit, password: 'generated-incorrect-password' });
  if (badPassword.status !== 401 || badPassword.body.code !== 'BACKUP_KEY_CONFIRMATION_FAILED' ||
      fs.existsSync(directory.keys)) {
    throw fixedError('C07_OWNER_INVALID_PASSWORD_EFFECT');
  }
  const logoutGrant = await freshGrant(mounted.client, sessionHeaders, OWNER_PASSWORD, invalidInit);
  const logout = await mounted.client.post('/api/auth/logout').send({});
  const revokedStatus = await mounted.unauthenticatedClient.get('/api/backup/keys/status').set('Cookie', ownerCookie);
  const revokedGrant = await mounted.unauthenticatedClient.post('/api/backup/keys/operations')
    .set('Cookie', ownerCookie).send({ request: invalidInit, grant: logoutGrant });
  if (logout.status !== 200) throw fixedError('C07_OWNER_LOGOUT_FAILED');
  if (revokedStatus.status !== 401) throw fixedError('C07_OWNER_REVOKED_SESSION_STATUS_ALLOWED');
  if (revokedGrant.status !== 401) throw fixedError('C07_OWNER_REVOKED_GRANT_ALLOWED');
  const relogin = await mounted.loginOwner(mounted.client);
  nativeCookieFromLogin(relogin);
  const initialize = await operate(mounted.client, sessionHeaders, mounted.password, invalidInit);
  if (initialize.state !== 'ready' || initialize.revision !== 0 || !fs.existsSync(directory.keys) || !fs.existsSync(directory.lifecycle)) {
    throw fixedError('C07_OWNER_INITIALIZATION_FAILED');
  }
  const pendingExportChecks = [noKeyExport.body.code];
  const rejectPendingEncryption = async current => {
    const key = current.keys.find(item => item.keyId === KEY1_ID);
    if (!key || key.role !== 'pending') throw fixedError('C07_OWNER_PENDING_KEY_STATE_INVALID');
    const response = await mounted.client.post('/api/backup/export/jobs').set(sessionHeaders).send({
      format_version: 2, terrariums: ['habitat'], categories: ['core'],
      encryption: { mode: 'managed-key', modelId: MODEL_ID, keyId: KEY1_ID,
        fingerprint: key.fingerprint, expectedRevision: current.revision }
    });
    if (response.status !== 409 || mounted.router.backupExportJobs.size !== 0) {
      throw fixedError('C07_OWNER_PENDING_KEY_ENCRYPTED_EXPORT_ALLOWED');
    }
    pendingExportChecks.push(response.body.code);
  };
  const created = await publishCandidate(mounted, KEY1_ID, EXPORT1_ID, {
    create: OPS.create1, export: OPS.export1, ack: OPS.ack1, activate: OPS.activate1
  }, { afterCreate: rejectPendingEncryption, afterDownload: rejectPendingEncryption });
  const keysRootInventory = privateTree(directory.keys);
  const deliveryInventory = privateTree(directory.delivery);
  if (keysRootInventory.length !== 1 || deliveryInventory.length !== 1) throw fixedError('C07_OWNER_K1_FILES_INVALID');
  const handoffRoot = path.join(caseRoot, 'owner-handoff');
  fs.mkdirSync(handoffRoot, { mode: 0o700 });
  const r1Name = 'recovery-k1.json';
  writePrivate(path.join(handoffRoot, r1Name), created.recovery);
  const aResult = await exportManagedArchive(mounted, created.status, KEY1_ID, created.key.fingerprint, 'A.zip');
  writePrivate(path.join(handoffRoot, aResult.name), aResult.bytes);
  const verificationRoot = path.join(fixtures.testDir, 'owner-verify-scratch');
  fs.mkdirSync(verificationRoot, { mode: 0o700 });
  const archiveCheck = await verifyEncryptedArchive({ archivePath: path.join(handoffRoot, aResult.name),
    recoveryBytes: created.recovery, expectedConfig: expected.configBytes,
    expectedRegistry: expected.registryBytes, scratchParent: verificationRoot });
  if (fs.readdirSync(verificationRoot).length !== 0) throw fixedError('C07_OWNER_C06_SCRATCH_RETAINED');
  const sourceUnchanged = fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json')).equals(expected.configBytes) &&
    fs.readFileSync(path.join(fixtures.notesDir, 'terrariums.json')).equals(expected.registryBytes);
  if (!sourceUnchanged) throw fixedError('C07_OWNER_SOURCE_CHANGED');
  const workflow = {
    version: 1,
    modelId: MODEL_ID,
    installLeaf: path.basename(fixtures.testDir),
    sourceNotesLeaf: path.basename(fixtures.testDir),
    sourceNotesDir: fixtures.notesDir,
    handoffLeaf: path.basename(handoffRoot),
    k1: { keyId: KEY1_ID, fingerprint: created.key.fingerprint, binding: created.exported.binding,
      createRequest: created.createRequest, exportRequest: created.exportRequest,
      ackRequest: created.ackRequest, activateRequest: created.activateRequest,
      recoveryName: r1Name, archiveName: aResult.name, archiveSha256: aResult.sha256 },
    expectedConfigSha256: digest(expected.configBytes),
    expectedRegistrySha256: digest(expected.registryBytes),
    setup: { initialized: true, recoveryDownloadedBeforeAck: true, activatedRole: created.key.role,
      archiveVerified: archiveCheck.verified, sourceUnchanged }
  };
  writeWorkflow(fixtures.testDir, workflow);
  const result = { ok: true, installLeaf: workflow.installLeaf, handoffLeaf: workflow.handoffLeaf,
    k1: { role: created.key.role, fingerprint: created.key.fingerprint, recoverySha256: digest(created.recovery),
      archiveSha256: aResult.sha256 }, archiveCheck, sourceUnchanged,
    privateFileCounts: { protected: keysRootInventory.length, recovery: deliveryInventory.length },
    unauthorizedDenied: authControls.unauthorizedDenied,
    forgedSessionDenied: authControls.forgedSessionDenied,
    badLoginDenied: authControls.badLoginDenied, keeperDenied: authControls.keeperDenied,
    demoDenied: authControls.demoDenied,
    nativeNegativeControlsNoSideEffects: authControls.nativeNegativeControlsNoSideEffects,
    logoutInvalidatedGrant: revokedGrant.status === 401,
    nativePasswordConfirmation: initialize.state === 'ready',
    authStateHasNoPlaintextPassword: !fs.readFileSync(directory.authState, 'utf8').includes(OWNER_PASSWORD),
    invalidPasswordDenied: badPassword.status === 401, noEarlyEncryption: pendingExportChecks.length === 3 };
  await mounted.close();
  expectedFreshRegistryBytes.fill(0);
  return result;
}

async function publishCandidate(mounted, keyId, exportId, opIds, hooks = {}) {
  let status = await readStatus(mounted.client, mounted.headers());
  const createRequest = requestOperation(status, 'CREATE_CANDIDATE', { keyId }, opIds.create);
  const created = await operate(mounted.client, mounted.headers(), mounted.password, createRequest);
  status = await readStatus(mounted.client, mounted.headers());
  if (typeof hooks.afterCreate === 'function') await hooks.afterCreate(status);
  const exportRequest = requestOperation(status, 'EXPORT_RECOVERY', { keyId, exportId }, opIds.export);
  const exported = await operate(mounted.client, mounted.headers(), mounted.password, exportRequest);
  if (exported.code !== 'C07C_DONE' || !exported.binding) throw fixedError('C07_OWNER_RECOVERY_PUBLICATION_FAILED');
  const recovery = await downloadRecovery(mounted.client, mounted.headers(), mounted.password, exported.binding, exportId);
  status = await readStatus(mounted.client, mounted.headers());
  if (status.exports.find(item => item.exportId === exportId)?.status !== 'published') {
    throw fixedError('C07_OWNER_DOWNLOAD_ACKNOWLEDGED_CUSTODY');
  }
  if (typeof hooks.afterDownload === 'function') await hooks.afterDownload(status);
  const ackRequest = requestOperation(status, 'ACK_EXPORT', { binding: exported.binding }, opIds.ack);
  await operate(mounted.client, mounted.headers(), mounted.password, ackRequest);
  status = await readStatus(mounted.client, mounted.headers());
  const activateRequest = requestOperation(status, 'ACTIVATE_CANDIDATE', { keyId }, opIds.activate);
  await operate(mounted.client, mounted.headers(), mounted.password, activateRequest);
  const finalStatus = await readStatus(mounted.client, mounted.headers());
  const key = finalStatus.keys.find(item => item.keyId === keyId);
  if (key?.role !== 'active') throw fixedError('C07_OWNER_ACTIVATION_FAILED');
  return { created, createRequest, exportRequest, exported, recovery, ackRequest,
    activateRequest, status: finalStatus, key };
}

async function exportManagedArchive(mounted, status, keyId, fingerprint, name) {
  const selection = { mode: 'managed-key', modelId: MODEL_ID, keyId, fingerprint, expectedRevision: status.revision };
  const accepted = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: selection
  });
  if (accepted.status !== 202 || accepted.body.encryption?.keyId !== keyId) throw fixedError('C07_OWNER_MANAGED_EXPORT_NOT_QUEUED');
  const job = await waitExport(mounted.client, mounted.headers(), accepted.body.job_id);
  if (job.status !== 'ready' || JSON.stringify(job).includes('passphrase')) throw fixedError('C07_OWNER_MANAGED_EXPORT_NOT_READY');
  const downloaded = await downloadArchive(mounted.client, mounted.headers(), accepted.body.job_id);
  return { name, bytes: downloaded.bytes, sha256: downloaded.sha256, job };
}

async function rotateK2(caseRoot, installRoot) {
  const workflow = readWorkflow(installRoot);
  const { fixtures, expected } = createSourceFixture('c07-owner-k2-source');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  const owner = createProductionOwnerKeyService({ notesDir: workflow.sourceNotesDir, rootDir: installRoot,
    modelId: MODEL_ID, dataRoots: [workflow.sourceNotesDir, fixtures.notesDir], now: FIXED_NOW });
  const mounted = mountProductionOwnerRoutePair(fixtures, owner, {
    crypto, env: { BACKUP_EXPORT_STAGING_DIR: exportStagingDir(workflow.sourceNotesDir) }
  });
  nativeCookieFromLogin(await mounted.loginOwner(mounted.client));
  const restartEvidence = mounted.router.managedExportStaging.state();
  const priorJob = workflow.restartProbe && mounted.router.backupExportJobs.get(workflow.restartProbe.jobId);
  const priorDownload = workflow.restartProbe
    ? await mounted.client.get(`/api/backup/export/jobs/${workflow.restartProbe.jobId}`)
    : null;
  const priorFilesExist = workflow.restartProbe && fs.existsSync(path.join(exportStagingDir(workflow.sourceNotesDir),
    workflow.restartProbe.archiveLeaf)) && fs.existsSync(path.join(exportStagingDir(workflow.sourceNotesDir),
    workflow.restartProbe.receiptLeaf));
  if (!workflow.restartProbe || restartEvidence.blocked || restartEvidence.settledJobs < 2 || priorJob ||
      priorDownload?.status !== 404 || !priorFilesExist) throw fixedError('C07_OWNER_SETTLED_RESTART_PROBE_FAILED');
  const before = await readStatus(mounted.client, mounted.headers());
  if (before.keys.find(item => item.keyId === KEY1_ID)?.role !== 'active') throw fixedError('C07_OWNER_K1_REOPEN_FAILED');
  const k2 = await publishCandidate(mounted, KEY2_ID, EXPORT2_ID, {
    create: OPS.create2, export: OPS.export2, ack: OPS.ack2, activate: OPS.activate2
  });
  const handoffRoot = path.join(caseRoot, workflow.handoffLeaf);
  const r2Name = 'recovery-k2.json';
  writePrivate(path.join(handoffRoot, r2Name), k2.recovery);
  const bResult = await exportManagedArchive(mounted, k2.status, KEY2_ID, k2.key.fingerprint, 'B.zip');
  writePrivate(path.join(handoffRoot, bResult.name), bResult.bytes);
  const status = await readStatus(mounted.client, mounted.headers());
  if (status.keys.map(item => item.role).join(',') !== 'decrypt-only,active') throw fixedError('C07_OWNER_K2_ROTATION_FAILED');
  const sourceUnchanged = fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json')).equals(expected.configBytes) &&
    fs.readFileSync(path.join(fixtures.notesDir, 'terrariums.json')).equals(expected.registryBytes);
  if (!sourceUnchanged) throw fixedError('C07_OWNER_SOURCE_CHANGED');
  workflow.sourceNotesDirs = [...new Set([workflow.sourceNotesDir, fixtures.notesDir])];
  workflow.k2 = { keyId: KEY2_ID, fingerprint: k2.key.fingerprint, binding: k2.exported.binding,
    createRequest: k2.createRequest, exportRequest: k2.exportRequest, ackRequest: k2.ackRequest,
    activateRequest: k2.activateRequest, recoveryName: r2Name, archiveName: bResult.name, archiveSha256: bResult.sha256 };
  workflow.rotation = { roles: status.keys.map(item => item.role), sourceUnchanged,
    restartEvidence: { noClockAdvance: true, noPreclean: true, priorJobNotReconstructed: true,
      priorArchiveAndReceiptPreserved: true, settledJobs: restartEvidence.settledJobs } };
  writeWorkflow(installRoot, workflow);
  await owner.close();
  fixtures.cleanTestDir();
  return { ok: true, k2: { role: k2.key.role, fingerprint: k2.key.fingerprint,
    recoverySha256: digest(k2.recovery), archiveSha256: bResult.sha256 },
  roles: status.keys.map(item => item.role), sourceUnchanged, restartEvidence: workflow.rotation.restartEvidence };
}

async function restartExportProbe(caseRoot, installRoot) {
  const workflow = readWorkflow(installRoot);
  const { fixtures } = createSourceFixture('c07-owner-settled-restart-probe');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  const owner = createProductionOwnerKeyService({ notesDir: workflow.sourceNotesDir, rootDir: installRoot,
    modelId: MODEL_ID, dataRoots: [workflow.sourceNotesDir, fixtures.notesDir], now: FIXED_NOW });
  let dispatch;
  const mounted = mountProductionOwnerRoutePair(fixtures, owner, {
    crypto,
    env: { BACKUP_EXPORT_STAGING_DIR: exportStagingDir(workflow.sourceNotesDir) },
    setImmediateFn: fn => { dispatch = fn; }
  });
  nativeCookieFromLogin(await mounted.loginOwner(mounted.client));
  const before = mounted.router.managedExportStaging.state();
  if (before.blocked || before.settledJobs < 1) throw fixedError('C07_OWNER_EXISTING_RECEIPT_NOT_REUSABLE');
  const status = await readStatus(mounted.client, mounted.headers());
  const accepted = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: keySelection(status, KEY1_ID)
  });
  if (accepted.status !== 202 || typeof dispatch !== 'function') throw fixedError('C07_OWNER_RESTART_PROBE_NOT_QUEUED');
  await dispatch();
  const job = mounted.router.backupExportJobs.get(accepted.body.job_id);
  const paths = mounted.router.managedExportStaging.filePaths(job.id);
  const after = mounted.router.managedExportStaging.state();
  if (job.status !== 'ready' || !fs.existsSync(paths.archivePath) || !fs.existsSync(paths.receiptPath) ||
      fs.existsSync(paths.tmpPath) || fs.existsSync(paths.scratchDir) || after.blocked) {
    throw fixedError('C07_OWNER_RESTART_PROBE_NOT_SETTLED');
  }
  workflow.restartProbe = { jobId: job.id, archiveLeaf: path.basename(paths.archivePath),
    receiptLeaf: path.basename(paths.receiptPath), sha256: job.sha256, downloaded: false, completedAt: job.finishedAt };
  writeWorkflow(installRoot, workflow);
  await owner.close();
  fixtures.cleanTestDir();
  return { ok: true, jobId: job.id, archiveSha256: job.sha256, downloaded: false,
    receiptPublished: true, tmpAbsent: true, scratchAbsent: true, priorReceipts: before.settledJobs };
}

async function crashExportAfterArchive(caseRoot) {
  const { fixtures } = createSourceFixture('c07-owner-crash-after-archive');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  let writerCalls = 0;
  const writer = async options => {
    writerCalls++;
    const archive = await createBackupArchiveToFile(options);
    const match = /^managed-export-([0-9a-f-]{36})\.zip$/.exec(path.basename(options.destPath));
    if (!match || !options.encryption || !archive.sha256 || !Number.isSafeInteger(archive.size)) {
      throw fixedError('C07_OWNER_CRASH_BARRIER_INVALID');
    }
    const workflow = { version: 1, modelId: MODEL_ID, installLeaf: path.basename(fixtures.testDir),
      sourceNotesDir: fixtures.notesDir, jobId: match[1], archiveLeaf: path.basename(options.destPath),
      archiveSha256: archive.sha256, archiveSize: archive.size };
    writeWorkflow(fixtures.testDir, workflow);
    const barrier = { barrier: 'managed-archive-produced-before-accounting', ok: true,
      installLeaf: workflow.installLeaf, jobId: workflow.jobId, archiveLeaf: workflow.archiveLeaf,
      archiveSha256: workflow.archiveSha256, archiveSize: workflow.archiveSize, writerCalls,
      nodeVersion: process.version, nodeAbi: process.versions.modules };
    barrier.sourceClosureLeaf = writeSourceClosure(caseRoot, 'crash-export-after-archive');
    fs.writeSync(1, `${JSON.stringify(barrier)}\n`);
    process.kill(process.pid, 'SIGKILL');
    return archive;
  };
  const mounted = mountProductionOwnerBackup(fixtures, { now: FIXED_NOW,
    backupOverrides: { crypto, createBackupArchiveToFile: writer, setImmediateFn: fn => setImmediate(fn) } });
  nativeCookieFromLogin(await mounted.loginOwner(mounted.client));
  const initial = await readStatus(mounted.client, mounted.headers());
  await operate(mounted.client, mounted.headers(), OWNER_PASSWORD,
    requestOperation(initial, 'INITIALIZE', {}, OPS.initialize));
  await publishCandidate(mounted, KEY1_ID, EXPORT1_ID, {
    create: OPS.create1, export: OPS.export1, ack: OPS.ack1, activate: OPS.activate1
  });
  const status = await readStatus(mounted.client, mounted.headers());
  const accepted = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: keySelection(status, KEY1_ID)
  });
  if (accepted.status !== 202) throw fixedError('C07_OWNER_CRASH_JOB_NOT_QUEUED');
  await new Promise(() => {});
}

async function auditCrashStaging(caseRoot, installRoot) {
  const workflow = readWorkflow(installRoot);
  const { fixtures } = createSourceFixture('c07-owner-crash-staging-audit');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  const staging = exportStagingDir(workflow.sourceNotesDir);
  const owner = createProductionOwnerKeyService({ notesDir: workflow.sourceNotesDir, rootDir: installRoot,
    modelId: MODEL_ID, dataRoots: [workflow.sourceNotesDir, staging, fixtures.notesDir], now: FIXED_NOW });
  let selectCalls = 0, writerCalls = 0;
  const backupKeys = { ...owner.service,
    async selectExport(...args) { selectCalls++; return owner.service.selectExport(...args); } };
  const mounted = mountProductionOwnerRoutePair(fixtures, owner, {
    backupKeys,
    crypto,
    env: { BACKUP_EXPORT_STAGING_DIR: staging },
    createBackupArchiveToFile: async options => { writerCalls++; return createBackupArchiveToFile(options); }
  });
  nativeCookieFromLogin(await mounted.loginOwner(mounted.client));
  const before = mounted.router.managedExportStaging.state();
  const paths = mounted.router.managedExportStaging.filePaths(workflow.jobId);
  const archiveStat = fs.lstatSync(paths.archivePath);
  const archiveSha256 = digest(fs.readFileSync(paths.archivePath));
  if (!before.blocked || mounted.router.backupExportJobs.size !== 0 || archiveSha256 !== workflow.archiveSha256 ||
      archiveStat.size !== workflow.archiveSize || fs.existsSync(paths.receiptPath) ||
      fs.existsSync(paths.tmpPath) || fs.existsSync(paths.scratchDir)) throw fixedError('C07_OWNER_CRASH_EVIDENCE_INVALID');
  const missingJob = await mounted.client.get(`/api/backup/export/jobs/${workflow.jobId}`);
  const status = await readStatus(mounted.client, mounted.headers());
  const denied = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: keySelection(status, KEY1_ID)
  });
  const after = mounted.router.managedExportStaging.state();
  const unchanged = digest(fs.readFileSync(paths.archivePath)) === workflow.archiveSha256 && !fs.existsSync(paths.receiptPath);
  if (missingJob.status !== 404 || denied.status !== 503 || denied.body.code !== 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' ||
      selectCalls !== 0 || writerCalls !== 0 || !unchanged || !after.blocked) {
    throw fixedError('C07_OWNER_CRASH_FENCE_FAILED');
  }
  await owner.close();
  fixtures.cleanTestDir();
  return { ok: true, blocked: true, noReceipt: true, noJobReconstructed: true,
    evidencePreserved: unchanged, newManagedWorkDenied: true, selectCalls, writerCalls,
    archiveSha256, jobId: workflow.jobId };
}

async function restartAudit(installRoot, expectedKey2) {
  const workflow = readWorkflow(installRoot);
  const owner = mountProductionOwnerKeysOnly({ notesDir: workflow.sourceNotesDir, rootDir: installRoot,
    modelId: MODEL_ID, dataRoots: workflow.sourceNotesDirs || [workflow.sourceNotesDir], now: FIXED_NOW });
  nativeCookieFromLogin(await owner.loginOwner(owner.client));
  const beforeStatus = await readStatus(owner.client, owner.headers());
  const expectedRoles = expectedKey2 ? 'decrypt-only,active' : 'active';
  if (beforeStatus.keys.map(item => item.role).join(',') !== expectedRoles) throw fixedError('C07_OWNER_RESTART_STATUS_INVALID');
  const keyRoot = path.join(workflow.sourceNotesDir, 'auth', 'backup-keys');
  const deliveryRoot = owner.deliveryRoot;
  const keysBefore = treeSignature(privateTree(keyRoot));
  const recoveryBefore = treeSignature(privateTree(deliveryRoot));
  const replays = [workflow.k1.createRequest, workflow.k1.exportRequest];
  if (expectedKey2) replays.push(workflow.k2.createRequest, workflow.k2.exportRequest);
  const codes = [], changedCodes = [];
  for (const request of replays) {
    const receipt = await operate(owner.client, owner.headers(), 'generated-owner-password', request);
    if (receipt.code !== 'C07C_DONE') throw fixedError('C07_OWNER_TERMINAL_REPLAY_FAILED');
    codes.push(receipt.code);
    const changed = request.type === 'CREATE_CANDIDATE'
      ? { ...request, keyId: '00000000-0000-4000-8000-000000000799' }
      : { ...request, exportId: '00000000-0000-4000-8000-000000001799' };
    const grant = await freshGrant(owner.client, owner.headers(), 'generated-owner-password', changed);
    const conflict = await owner.client.post('/api/backup/keys/operations')
      .set(owner.headers()).send({ request: changed, grant });
    if (conflict.status !== 409 || conflict.body.code !== 'C07C_CONFLICT') {
      throw fixedError('C07_OWNER_CHANGED_REQUEST_REPLAY_NOT_CONFLICT');
    }
    changedCodes.push(conflict.body.code);
  }
  const afterStatus = await readStatus(owner.client, owner.headers());
  const keysAfter = treeSignature(privateTree(keyRoot));
  const recoveryAfter = treeSignature(privateTree(deliveryRoot));
  await owner.close();
  if (JSON.stringify(beforeStatus) !== JSON.stringify(afterStatus) || keysBefore !== keysAfter || recoveryBefore !== recoveryAfter) {
    throw fixedError('C07_OWNER_RESTART_REPUBLISHED_MATERIAL');
  }
  return { ok: true, roles: afterStatus.keys.map(item => item.role), replayCodes: codes,
    changedRequestCodes: changedCodes, keyFilesUnchanged: true, recoveryFilesUnchanged: true };
}

async function loseK2(caseRoot, installRoot) {
  const workflow = readWorkflow(installRoot);
  const { fixtures } = createSourceFixture('c07-owner-loss-source');
  if (path.dirname(fixtures.testDir) !== caseRoot) throw fixedError('C07_OWNER_SCRATCH_ROOT_MISMATCH');
  const owner = createProductionOwnerKeyService({ notesDir: workflow.sourceNotesDir, rootDir: installRoot,
    modelId: MODEL_ID, dataRoots: [...new Set([...(workflow.sourceNotesDirs || [workflow.sourceNotesDir]), fixtures.notesDir])],
    now: FIXED_NOW });
  let dispatch;
  let writerCalls = 0;
  const mounted = mountProductionOwnerRoutePair(fixtures, owner, {
    crypto,
    env: { BACKUP_EXPORT_STAGING_DIR: exportStagingDir(workflow.sourceNotesDir) },
    setImmediateFn: fn => { dispatch = fn; },
    createBackupArchiveToFile: async options => { writerCalls++; return createBackupArchiveToFile(options); }
  });
  const ownerLogin = await mounted.loginOwner(mounted.client);
  const ownerCookie = nativeCookieFromLogin(ownerLogin);
  const before = await readStatus(mounted.client, mounted.headers());
  const selected = keySelection(before, KEY2_ID);
  const staleRequest = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: selected
  });
  if (staleRequest.status !== 202 || typeof dispatch !== 'function') throw fixedError('C07_OWNER_STALE_JOB_NOT_QUEUED');
  const lostRequest = requestOperation(before, 'REPORT_LOST', { keyId: KEY2_ID }, OPS.lose2);
  const lost = await operate(mounted.client, mounted.headers(), 'generated-owner-password', lostRequest);
  await dispatch();
  const staleJob = mounted.router.backupExportJobs.get(staleRequest.body.job_id);
  if (staleJob.status !== 'failed' || staleJob.path !== null || writerCalls !== 0) throw fixedError('C07_OWNER_LOST_KEY_FELL_BACK');
  const after = await readStatus(mounted.client, mounted.headers());
  if (after.keys.map(item => item.role).join(',') !== 'decrypt-only,retired' || lost.code !== 'C07C_DONE') {
    throw fixedError('C07_OWNER_KEY_LOSS_STATE_INVALID');
  }
  const count = mounted.router.backupExportJobs.size;
  for (const keyId of [KEY1_ID, KEY2_ID]) {
    const current = await readStatus(mounted.client, mounted.headers());
    const key = current.keys.find(item => item.keyId === keyId);
    const rejected = await mounted.client.post('/api/backup/export/jobs').set(mounted.headers()).send({
      format_version: 2, terrariums: ['habitat'], categories: ['core'],
      encryption: { mode: 'managed-key', modelId: MODEL_ID, keyId, fingerprint: key.fingerprint,
        expectedRevision: current.revision }
    });
    if (rejected.status !== 409) throw fixedError('C07_OWNER_LOST_KEY_REUSED');
  }
  if (mounted.router.backupExportJobs.size !== count) throw fixedError('C07_OWNER_LOST_KEY_QUEUED');
  const logoutRequest = requestOperation(after, 'RESTORE_MATERIAL', {
    jobId: '00000000-0000-4000-8000-000000000777', sha256: 'a'.repeat(64), phase: 'preview',
    sourceSha256: 'b'.repeat(64)
  });
  const staleGrant = await freshGrant(mounted.client, mounted.headers(), OWNER_PASSWORD, logoutRequest);
  const loggedOut = await mounted.client.post('/api/auth/logout').send({});
  const protectedBeforeRevoke = treeSignature(privateTree(path.join(workflow.sourceNotesDir, 'auth', 'backup-keys')));
  const revoked = await mounted.unauthenticatedClient.get('/api/backup/keys/status').set('Cookie', ownerCookie);
  const invalidatedGrant = await mounted.unauthenticatedClient.post('/api/backup/keys/confirm')
    .set('Cookie', ownerCookie).send({ request: logoutRequest, password: OWNER_PASSWORD });
  const protectedAfterRevoke = treeSignature(privateTree(path.join(workflow.sourceNotesDir, 'auth', 'backup-keys')));
  const grantReplay = await mounted.unauthenticatedClient.post('/api/backup/keys/operations')
    .set('Cookie', ownerCookie).send({ request: logoutRequest, grant: staleGrant });
  if (loggedOut.status !== 200 || revoked.status !== 401 || invalidatedGrant.status !== 401 ||
      grantReplay.status !== 401 || protectedBeforeRevoke !== protectedAfterRevoke) {
    throw fixedError('C07_OWNER_REVOKED_SESSION_EFFECT');
  }
  await owner.close();
  fixtures.cleanTestDir();
  workflow.loss = { roles: after.keys.map(item => item.role), staleJobFailed: staleJob.status === 'failed',
    noFallback: writerCalls === 0, noNewJobQueued: mounted.router.backupExportJobs.size === count,
    revokedSessionDenied: revoked.status === 401 };
  writeWorkflow(installRoot, workflow);
  return { ok: true, roles: workflow.loss.roles, staleJobFailed: true, noFallback: true,
    noNewJobQueued: true, revokedSessionDenied: true, logoutInvalidatedGrant: true };
}

async function runCommand(command, args) {
  const caseRoot = args.caseRoot;
  if (command === 'setup-k1') return setupK1(caseRoot);
  if (command === 'restart-audit') return restartAudit(args.installRoot, false);
  if (command === 'restart-export-probe') return restartExportProbe(caseRoot, args.installRoot);
  if (command === 'rotate-k2') return rotateK2(caseRoot, args.installRoot);
  if (command === 'restart-audit-k2') return restartAudit(args.installRoot, true);
  if (command === 'lose-k2') return loseK2(caseRoot, args.installRoot);
  if (command === 'crash-export-after-archive') return crashExportAfterArchive(caseRoot);
  if (command === 'audit-crash-staging') return auditCrashStaging(caseRoot, args.installRoot);
  if (command === 'fresh-restore') return freshRestore({ caseRoot, handoffRoot: args.handoffRoot,
    expectedMode: 'success', freshModelId: FRESH_MODEL_ID, fixedNow: FIXED_NOW,
    ownerPassword: OWNER_PASSWORD, createSourceFixture, freshGrant, safeFailureCode });
  if (command === 'fresh-wrong-pair') return freshRestore({ caseRoot, handoffRoot: args.handoffRoot,
    expectedMode: 'wrong-pair', freshModelId: FRESH_MODEL_ID, fixedNow: FIXED_NOW,
    ownerPassword: OWNER_PASSWORD, createSourceFixture, freshGrant, safeFailureCode });
  throw fixedError('C07_OWNER_WORKER_COMMAND_INVALID');
}

async function main(argv = process.argv.slice(2)) {
  if (!Array.isArray(argv) || argv.length < 2 || !COMMANDS.has(argv[0])) {
    process.stderr.write('C07_OWNER_WORKER_ARGUMENTS_INVALID\n');
    process.exitCode = 1;
    return;
  }
  const command = argv[0];
  const caseRoot = argv[1];
  const installRoot = argv[2];
  const handoffRoot = argv[2];
  if (typeof caseRoot !== 'string' || !path.isAbsolute(caseRoot) || path.resolve(caseRoot) !== caseRoot) {
    process.stderr.write('C07_OWNER_CASE_ROOT_INVALID\n');
    process.exitCode = 1;
    return;
  }
  process.env.TMPDIR = caseRoot;
  installJestFunctionShim();
  try {
    const result = await runCommand(command, { caseRoot, installRoot, handoffRoot });
    const sourceClosureLeaf = writeSourceClosure(caseRoot, command);
    const output = { ...result, sourceClosureLeaf, nodeVersion: process.version, nodeAbi: process.versions.modules };
    const frame = JSON.stringify(output);
    if (frame.length > 4096) throw fixedError('C07_OWNER_WORKER_OUTPUT_LIMIT');
    if ([...SENSITIVE_CANARIES].some(value => frame.includes(value))) throw fixedError('C07_OWNER_WORKER_SECRET_CANARY');
    if (containsRecoverySourceField(output)) throw fixedError('C07_OWNER_WORKER_RECOVERY_SOURCE_FIELD');
    process.stdout.write(`${frame}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: safeFailureCode(error) })}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = Object.freeze({ MODEL_ID, FRESH_MODEL_ID, KEY1_ID, KEY2_ID, EXPORT1_ID, EXPORT2_ID,
  OPS, CONFIG_BYTES, REGISTRY, COMMANDS, fixedError, digest, installJestFunctionShim, writePrivate,
  writeWorkflow, readWorkflow, requireStatus, requestOperation, freshGrant, operate, readStatus,
  nativeCookieFromLogin, downloadRecovery, waitExport, downloadArchive, keySelection, privateTree, treeSignature,
  verifyEncryptedArchive, ensureSourceFiles, createSourceFixture, setupK1, publishCandidate,
  exportManagedArchive, rotateK2, restartExportProbe, crashExportAfterArchive, auditCrashStaging,
  restartAudit, loseK2, freshRestore,
  safeFailureCode, runCommand, main });
