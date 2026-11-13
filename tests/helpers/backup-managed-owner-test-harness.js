'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createBackupRouter } = require('../../routes/backup');
const { encodeRecoveryCandidate, decodeRecoveryCandidateSource } = require('../../lib/backup-recovery-artifact');
const { createBackupKeysService } = require('../../lib/services/backup-keys');
const { createBackupKeysRouter } = require('../../routes/backup-keys');
const { parseBackupKeyOwnerConfig } = require('../../lib/backup-key-owner-config');
const { createBackupOwnerAuthPorts } = require('../../lib/backup-owner-auth');
const { createLocalAuthService, emptyState, createUser, saveState, clearSessionCookie } = require('../../lib/local-auth');
const { createAuthRouter } = require('../../routes/auth');
const { createLocalAuthGate } = require('../../lib/middleware/local-auth-gate');
const { createAuthorizationGate } = require('../../lib/middleware/authorization-gate');
const { normalizeRole, ROLES } = require('../../lib/authorization');
const { resolveExportStagingDir } = require('../../lib/backup-export-jobs');
const { resolveRestoreStagingDir } = require('../../lib/restore-jobs');

function selectionFor(passphrase, overrides = {}) {
  return {
    mode: 'managed-key',
    modelId: '00000000-0000-4000-8000-000000070001',
    keyId: '00000000-0000-4000-8000-000000000701',
    fingerprint: crypto.createHash('sha256').update(passphrase).digest('hex'),
    expectedRevision: 5,
    ...overrides
  };
}

function sameSelection(left, right) {
  return Boolean(left && right && Object.keys(left).length === 5 && Object.keys(right).length === 5 &&
    ['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision'].every(field => left[field] === right[field]));
}

function keyError(code) {
  return Object.assign(new Error(code), { code });
}

function makeRecoveryArtifact(passphrase, overrides = {}) {
  const identity = {
    modelId: '00000000-0000-4000-8000-000000070001',
    purpose: 'portable-backup',
    keyId: '00000000-0000-4000-8000-000000000701',
    fingerprint: crypto.createHash('sha256').update(Buffer.from(passphrase, 'utf8')).digest('hex'),
    keyGeneration: 1,
    exportId: '00000000-0000-4000-8000-000000001701',
    exportGeneration: 1,
    descriptorVersion: 1,
    ...overrides
  };
  const bytes = encodeRecoveryCandidate(identity, passphrase);
  return { identity, bytes, text: bytes.toString('utf8'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function recoveryConfirmation({ jobId, sha256, phase, sourceSha256, opId = crypto.randomUUID() }) {
  return { request: { opId, expectedRevision: 0, type: 'RESTORE_MATERIAL', jobId, sha256, phase, sourceSha256 },
    grant: 'generated-single-use-test-grant' };
}

function createStrictRecoveryRestorePort({ hooks = {} } = {}) {
  const calls = [];

  async function withRestoreMaterial(req, binding, use) {
    const body = req?.body || {};
    const sourceFields = ['passphrase', 'managedKey', 'recoveryFile'].filter(field => Object.hasOwn(body, field));
    const sourceType = sourceFields.length === 1 ? sourceFields[0] : 'invalid';
    const sourceValue = body[sourceFields[0]];
    const sourceBytes = sourceType === 'recoveryFile' && typeof sourceValue === 'string'
      ? Buffer.from(sourceValue, 'utf8') : null;
    const sourceSha256 = sourceBytes ? crypto.createHash('sha256').update(sourceBytes).digest('hex') : null;
    calls.push({ jobId: binding?.jobId, sha256: binding?.sha256, phase: binding?.phase,
      sourceType, sourceSha256 });
    try {
      if (req?.testOwner?.authenticated !== true || req.testOwner.role !== 'Owner' || req.testOwner.demo === true ||
          req.testOwner.sessionLive !== true) throw keyError('BACKUP_KEY_AUTHORITY_REQUIRED');
      if (typeof binding?.jobId !== 'string' || !/^[a-f0-9-]{36}$/.test(binding.jobId) ||
          !/^[a-f0-9]{64}$/.test(binding.sha256 || '') || !['preview', 'apply'].includes(binding.phase) ||
          typeof use !== 'function') throw keyError('BACKUP_KEY_RESTORE_BINDING_INVALID');
      if (sourceFields.length !== 1 || sourceType !== 'recoveryFile' ||
          typeof sourceValue !== 'string' || sourceBytes.length > 8 * 1024) throw keyError('BACKUP_KEY_MATERIAL_INVALID');
      if (!body.keyConfirmation || Object.keys(body.keyConfirmation).length !== 2 ||
          !Object.hasOwn(body.keyConfirmation, 'request') || !Object.hasOwn(body.keyConfirmation, 'grant') ||
          body.keyConfirmation.grant !== 'generated-single-use-test-grant') throw keyError('BACKUP_KEY_CONFIRMATION_REQUIRED');
      const requestFields = body.keyConfirmation.request;
      const expectedFields = ['opId', 'expectedRevision', 'type', 'jobId', 'sha256', 'phase', 'sourceSha256'];
      if (!requestFields || typeof requestFields !== 'object' || Array.isArray(requestFields) ||
          Object.keys(requestFields).length !== expectedFields.length ||
          !expectedFields.every(field => Object.hasOwn(requestFields, field)) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestFields.opId) ||
          requestFields.expectedRevision !== 0 || requestFields.type !== 'RESTORE_MATERIAL' ||
          requestFields.jobId !== binding.jobId || requestFields.sha256 !== binding.sha256 ||
          requestFields.phase !== binding.phase || requestFields.sourceSha256 !== sourceSha256) {
        throw keyError('BACKUP_KEY_CONFIRMATION_INVALID');
      }
      const handle = decodeRecoveryCandidateSource(sourceBytes);
      try {
        await use(handle.material);
        const uncertain = typeof hooks.accountingUncertain === 'function'
          ? hooks.accountingUncertain(binding)
          : hooks.accountingUncertain === true;
        if (uncertain) throw keyError('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
      } finally { handle.release(); }
    } finally {
      sourceBytes?.fill(0);
      for (const field of ['passphrase', 'managedKey', 'recoveryFile', 'keyConfirmation']) delete body[field];
    }
  }

  return { service: Object.freeze({ withRestoreMaterial }), calls };
}

function createStrictManagedBackupKeys({ selection, passphrase }) {
  const state = {
    selection: { ...selection },
    revision: selection.expectedRevision,
    active: true,
    leaseActive: false,
    accountingUncertain: false,
    calls: { selectExport: [], withExportMaterial: [], withRestoreMaterial: [] }
  };
  const authority = Object.freeze({ opaqueAuthority: Symbol('managed-backup-authority') });

  function assertOwner(req) {
    if (req?.testOwner?.authenticated !== true || req.testOwner.role !== 'Owner' || req.testOwner.demo === true ||
        req.testOwner.sessionLive !== true) throw keyError('BACKUP_KEY_AUTHORITY_REQUIRED');
  }

  function currentSelection() {
    return { ...state.selection, expectedRevision: state.revision };
  }

  function assertCurrentSelection(value) {
    if (!state.active || !sameSelection(value, currentSelection())) throw keyError('C07C_REVISION_MISMATCH');
  }

  async function selectExport(req, value) {
    state.calls.selectExport.push({ req, selection: { ...value } });
    assertOwner(req);
    assertCurrentSelection(value);
    return { authority, selection: { ...value } };
  }

  async function withExportMaterial(suppliedAuthority, value, jobId, use) {
    state.calls.withExportMaterial.push({ selection: { ...value }, jobId });
    if (suppliedAuthority !== authority || typeof jobId !== 'string' || jobId.length === 0 ||
        typeof use !== 'function') throw keyError('BACKUP_KEY_AUTHORITY_REQUIRED');
    assertCurrentSelection(value);
    if (state.leaseActive) throw keyError('C07C_RECOVERY_REQUIRED');
    state.leaseActive = true;
    const bytes = Buffer.from(passphrase);
    try {
      await use(bytes);
      if (state.accountingUncertain) throw keyError('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
    } finally {
      bytes.fill(0);
      state.leaseActive = false;
    }
  }

  return { service: Object.freeze({ selectExport, withExportMaterial }), state, authority };
}

function mountOwnerBackup(fixtures, overrides = {}) {
  const deps = fixtures.backupDeps(overrides);
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req, _res, next) => {
    const authenticated = req.get('x-c07-test-owner') === 'owner';
    req.testOwner = { authenticated, role: authenticated ? 'Owner' : 'Keeper', demo: false, sessionLive: authenticated };
    next();
  });
  const router = createBackupRouter(deps);
  app.locals.backupExportJobs = router.backupExportJobs;
  app.locals.cleanupBackupExportJobs = router.cleanupBackupExportJobs;
  app.use(router);
  return { app, client: request(app), router, deps };
}

function seedNativeOwnerAuth({ notesDir, fsImpl, ownerPassword }) {
  const authDir = path.join(notesDir, 'auth');
  fsImpl.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(authDir, 'local-auth.json');
  const setupTokenFile = path.join(authDir, 'setup-token.txt');
  const accounts = {
    owner: { email: 'generated-owner@example.test', username: 'generated-owner', password: ownerPassword },
    keeper: { email: 'generated-keeper@example.test', username: 'generated-keeper', password: 'generated-keeper-password' },
    demo: { email: 'generated-demo@example.test', username: 'generated-demo', password: 'generated-demo-password' }
  };
  if (!fsImpl.existsSync(stateFile)) {
    let state = emptyState();
    for (const account of Object.values(accounts)) state = createUser(state, account).state;
    const roles = { [accounts.owner.email]: 'owner', [accounts.keeper.email]: 'keeper', [accounts.demo.email]: 'demo' };
    state.users = state.users.map(user => ({ ...user, role: roles[user.email] }));
    saveState(stateFile, state);
  }
  const persisted = fsImpl.readFileSync(stateFile, 'utf8');
  if (Object.values(accounts).some(account => persisted.includes(account.password))) {
    throw new Error('C07_OWNER_PLAINTEXT_PASSWORD_PERSISTED');
  }
  const auth = createLocalAuthService({ notesDir, stateFile, setupTokenFile });
  return { auth, authDir, stateFile, setupTokenFile, accounts, notesDir };
}

function createProductionOwnerKeyService({ notesDir, rootDir, fsImpl = require('node:fs'), modelId = '00000000-0000-4000-8000-000000070001',
  password = 'generated-owner-password', now: initialNow,
  deliveryDirName = 'recovery-delivery', dataRoots = [], envOverrides = {} } = {}) {
  const resolvedRoot = rootDir || path.dirname(notesDir);
  const exportStagingDir = resolveExportStagingDir({ env: {}, notesDir });
  const restoreStagingDir = resolveRestoreStagingDir({ env: {}, notesDir });
  const deliveryRoot = path.join(resolvedRoot, deliveryDirName);
  const config = parseBackupKeyOwnerConfig({
    env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: modelId,
      BACKUP_KEY_RECOVERY_DELIVERY_DIR: deliveryRoot, ...envOverrides },
    notesDir,
    dataRoots: [...new Set([notesDir, exportStagingDir, restoreStagingDir, ...dataRoots])]
  });
  const nativeAuth = seedNativeOwnerAuth({ notesDir, fsImpl, ownerPassword: password });
  const authPorts = createBackupOwnerAuthPorts({ getLocalAuthService: () => nativeAuth.auth, localAuthEnabled: () => true });
  let now = initialNow || 1_798_000_000_000;
  const service = createBackupKeysService({
    config,
    fs: fsImpl,
    Database: require('better-sqlite3'),
    crypto,
    now: () => now,
    ...authPorts
  });
  async function close() {
    try { await service.close(); }
    finally { await nativeAuth.auth.close(); }
  }
  return {
    service, config, deliveryRoot, nativeAuth,
    password,
    headers: () => ({}),
    close,
    async loginOwner(client) { return client.post('/api/auth/login').send({
      email: nativeAuth.accounts.owner.email, password
    }); },
    async loginKeeper(client) { return client.post('/api/auth/login').send({
      email: nativeAuth.accounts.keeper.email, password: nativeAuth.accounts.keeper.password
    }); },
    async loginDemo(client) { return client.post('/api/auth/login').send({
      email: nativeAuth.accounts.demo.email, password: nativeAuth.accounts.demo.password
    }); },
    advanceClock(milliseconds) { now += milliseconds; }
  };
}

function createNativeAuthRouter(owner) {
  return createAuthRouter({
    getLocalAuthService: () => owner.nativeAuth.auth,
    localAuthEnabled: () => true,
    clearSessionCookie,
    notesDir: owner.nativeAuth.notesDir,
    renderLocalAuthPage: (_req, res) => res.status(404).end(),
    renderLocalAuthRecoveryPage: (_req, res) => res.status(404).end(),
    renderPasswordResetPage: (_req, res) => res.status(404).end(),
    renderPasswordResetRequestPage: (_req, res) => res.status(404).end()
  });
}

function observeBackupKeysForRoute(service, calls) {
  return Object.freeze({ ...service,
    async selectExport(...args) { calls.selectExport++; return service.selectExport(...args); },
    async withExportMaterial(...args) { calls.withExportMaterial++; return service.withExportMaterial(...args); }
  });
}

const LOCAL_AUTH_API_PATHS = new Set([
  '/api/auth/status', '/api/auth/setup', '/api/auth/login', '/api/auth/logout', '/api/auth/recover',
  '/api/auth/invitations/accept', '/api/auth/invitations/activate', '/api/auth/reset-request',
  '/api/auth/reset-complete', '/api/auth/reauth/password'
]);

function mountNativeGateChain(app, owner, { demoScope = false } = {}) {
  app.use(createNativeAuthRouter(owner));
  if (demoScope) app.use((req, _res, next) => { req.tPaths = { demo: true }; next(); });
  app.use(createLocalAuthGate({ getLocalAuthService: () => owner.nativeAuth.auth,
    localAuthEnabled: () => true, localAuthApiPaths: LOCAL_AUTH_API_PATHS,
    localAuthPreAuthAssetPaths: new Set(), localAuthStyleguideBypass: () => false,
    localAuthStyleguidePaths: new Set() }));
  app.use(createAuthorizationGate({ localAuthEnabled: () => true }));
}

async function verifyNativeOwnerAuthControls({ mounted, backupKeyCalls, productionWriterCalls, modelId, keyId,
  keysRoot, lifecycleRoot }) {
  const headers = mounted.headers();
  const unauthenticated = await mounted.unauthenticatedClient.get('/api/backup/keys/status');
  const forged = await mounted.unauthenticatedClient.get('/api/backup/keys/status')
    .set('x-c07-owner-session', 'generated-forged-session-token');
  const forgedCookie = await mounted.unauthenticatedClient.get('/api/backup/keys/status')
    .set('Cookie', 'tt_session=generated-forged-native-cookie');
  const badLogin = await mounted.unauthenticatedClient.post('/api/auth/login').send({
    email: mounted.nativeAuth.accounts.owner.email, password: 'generated-incorrect-password'
  });
  const anonymousBackupExport = await mounted.unauthenticatedClient.post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: {
      mode: 'managed-key', modelId, keyId, fingerprint: 'a'.repeat(64), expectedRevision: 0
    }
  });
  if (unauthenticated.status !== 401 || forged.status !== 401 || forgedCookie.status !== 401 ||
      anonymousBackupExport.status !== 401 || badLogin.status !== 401 ||
      mounted.router.backupExportJobs.size !== 0 || backupKeyCalls.selectExport !== 0 ||
      backupKeyCalls.withExportMaterial !== 0 || productionWriterCalls() !== 0) {
    throw keyError('C07_OWNER_NATIVE_AUTH_NEGATIVE_CONTROL_FAILED');
  }

  const ownerLogin = await mounted.loginOwner(mounted.client);
  const initialResponse = await mounted.client.get('/api/backup/keys/status').set(headers);
  const initial = initialResponse.body;
  if (initialResponse.status !== 200 || initial.state !== 'not-initialized' ||
      mounted.deps.fs.existsSync(keysRoot) || mounted.deps.fs.existsSync(lifecycleRoot)) {
    throw keyError('C07_OWNER_STARTUP_INITIALIZED_STATE');
  }
  const noKeyExport = await mounted.client.post('/api/backup/export/jobs').set(headers).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'],
    encryption: { mode: 'managed-key', modelId, keyId, fingerprint: 'a'.repeat(64), expectedRevision: 0 }
  });
  if (noKeyExport.status !== 409 || mounted.router.backupExportJobs.size !== 0) {
    throw keyError('C07_OWNER_UNINITIALIZED_ENCRYPTED_EXPORT_ALLOWED');
  }

  const keeperBaseline = { jobs: mounted.router.backupExportJobs.size,
    selectExport: backupKeyCalls.selectExport, withExportMaterial: backupKeyCalls.withExportMaterial,
    productionWriterCalls: productionWriterCalls() };
  const keeperLogin = await mounted.loginKeeper(mounted.keeperClient);
  const keeperStatus = await mounted.keeperClient.get('/api/backup/keys/status').set(headers);
  const keeperExport = await mounted.keeperClient.post('/api/backup/export/jobs').set(headers).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: {
      mode: 'managed-key', modelId, keyId, fingerprint: 'a'.repeat(64), expectedRevision: 0
    }
  });
  if (keeperLogin.status !== 200) throw keyError('C07_OWNER_KEEPER_NATIVE_LOGIN_FAILED');
  if (keeperStatus.status !== 403) throw keyError('C07_OWNER_KEEPER_STATUS_ALLOWED');
  if (keeperExport.status !== 403) throw keyError('C07_OWNER_KEEPER_EXPORT_ALLOWED');
  const keeperNoSideEffects = mounted.router.backupExportJobs.size === keeperBaseline.jobs &&
    backupKeyCalls.selectExport === keeperBaseline.selectExport &&
    backupKeyCalls.withExportMaterial === keeperBaseline.withExportMaterial &&
    productionWriterCalls() === keeperBaseline.productionWriterCalls;
  if (!keeperNoSideEffects) throw keyError('C07_OWNER_KEEPER_EXPORT_SIDE_EFFECT');

  const demoLogin = await mounted.loginDemo(mounted.demoClient);
  const demoStatus = await mounted.demoClient.get('/api/backup/keys/status').set(headers);
  const demoExport = await mounted.demoClient.post('/api/backup/export/jobs').set(headers).send({
    format_version: 2, terrariums: ['habitat'], categories: ['core'], encryption: {
      mode: 'managed-key', modelId, keyId, fingerprint: 'a'.repeat(64), expectedRevision: 0
    }
  });
  if (demoLogin.status !== 200) throw keyError('C07_OWNER_DEMO_NATIVE_LOGIN_FAILED');
  if (demoStatus.status !== 403) throw keyError('C07_OWNER_DEMO_STATUS_ALLOWED');
  const demoNoSideEffects = mounted.router.backupExportJobs.size === keeperBaseline.jobs &&
    backupKeyCalls.selectExport === keeperBaseline.selectExport &&
    backupKeyCalls.withExportMaterial === keeperBaseline.withExportMaterial &&
    productionWriterCalls() === keeperBaseline.productionWriterCalls;
  if (demoExport.status !== 403) {
    if (!demoNoSideEffects) throw keyError('C07_OWNER_DEMO_EXPORT_PROVIDER_REACHED');
    if (demoExport.status === 202) throw keyError('C07_OWNER_DEMO_EXPORT_QUEUED');
    throw keyError('C07_OWNER_DEMO_EXPORT_DENIAL_STATUS_INVALID');
  }
  if (!demoNoSideEffects) throw keyError('C07_OWNER_DEMO_EXPORT_SIDE_EFFECT');
  return Object.freeze({ headers, ownerLogin, initial, noKeyExport,
    unauthorizedDenied: unauthenticated.status === 401 && anonymousBackupExport.status === 401,
    forgedSessionDenied: forged.status === 401 && forgedCookie.status === 401,
    badLoginDenied: badLogin.status === 401,
    keeperDenied: keeperStatus.status === 403 && keeperExport.status === 403,
    demoDenied: demoStatus.status === 403 && demoExport.status === 403,
    nativeNegativeControlsNoSideEffects: keeperNoSideEffects && demoNoSideEffects });
}

function mountProductionOwnerKeysOnly(options) {
  const owner = createProductionOwnerKeyService(options);
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  mountNativeGateChain(app, owner);
  const router = createBackupKeysRouter({ service: owner.service });
  app.use(router);
  const demoApp = express();
  demoApp.use(express.json({ limit: '50mb' }));
  mountNativeGateChain(demoApp, owner, { demoScope: true });
  demoApp.use(createBackupKeysRouter({ service: owner.service }));
  return { ...owner, app, client: request.agent(app), unauthenticatedClient: request(app),
    demoClient: request.agent(demoApp), router };
}

function mountProductionOwnerRoutePair(fixtures, owner, overrides = {}) {
  const { backupKeyObservation, ...routeOverrides } = overrides;
  const backupKeys = routeOverrides.backupKeys || (backupKeyObservation
    ? observeBackupKeysForRoute(owner.service, backupKeyObservation) : owner.service);
  const deps = fixtures.backupDeps({ ...routeOverrides, backupKeys,
    authorizeOwner: routeOverrides.authorizeOwner ||
      (req => Boolean(req.auth?.user) && normalizeRole(req.auth.user.role) === ROLES.OWNER) });
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  mountNativeGateChain(app, owner);
  const keyRouter = createBackupKeysRouter({ service: owner.service });
  const backupRouter = createBackupRouter(deps);
  app.use(keyRouter);
  app.use(backupRouter);
  const demoApp = express();
  demoApp.use(express.json({ limit: '50mb' }));
  mountNativeGateChain(demoApp, owner, { demoScope: true });
  demoApp.use(createBackupKeysRouter({ service: owner.service }));
  demoApp.use(backupRouter);
  app.locals.backupExportJobs = backupRouter.backupExportJobs;
  app.locals.cleanupBackupExportJobs = backupRouter.cleanupBackupExportJobs;
  return { ...owner, app, client: request.agent(app), keeperClient: request.agent(app), unauthenticatedClient: request(app),
    demoClient: request.agent(demoApp), router: backupRouter, keyRouter, deps };
}

function mountProductionOwnerBackup(fixtures, options = {}) {
  const modelId = options.modelId || '00000000-0000-4000-8000-000000070001';
  const owner = createProductionOwnerKeyService({
    notesDir: fixtures.notesDir,
    rootDir: fixtures.testDir,
    fsImpl: fixtures.fs,
    modelId,
    password: options.password,
    now: options.now,
    deliveryDirName: options.deliveryDirName || 'recovery-delivery',
    dataRoots: options.dataRoots,
    envOverrides: options.envOverrides
  });
  const mounted = mountProductionOwnerRoutePair(fixtures, owner, {
    ...options.backupOverrides,
    ...(options.backupKeyObservation ? { backupKeyObservation: options.backupKeyObservation } : {})
  });
  return {
    ...mounted,
    service: owner.service,
    ...owner
  };
}

module.exports = { selectionFor, createStrictManagedBackupKeys, makeRecoveryArtifact,
  recoveryConfirmation, createStrictRecoveryRestorePort, mountOwnerBackup, createProductionOwnerKeyService,
  mountProductionOwnerKeysOnly, mountProductionOwnerRoutePair, mountProductionOwnerBackup,
  verifyNativeOwnerAuthControls };
