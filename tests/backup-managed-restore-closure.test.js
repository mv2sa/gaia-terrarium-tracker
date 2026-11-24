'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createExternalFixtureScratch } = require('./helpers/private-fixture-scratch');

const OWNER_PASSWORD = 'generated-owner-password';
const MODEL_ID = '00000000-0000-4000-8000-000000070001';
const sourceConfig = Buffer.from('{"fixture":"managed-close-source","value":"independent-known-bytes"}', 'utf8');
const priorConfig = Buffer.from('{"fixture":"managed-close-prior-target"}', 'utf8');

let fixturesFactory;
let ownerHarness;
let fixture;
let preserveFixture = false;
const closeControl = { failNextClose: false, records: [] };

function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function instrumentDatasetFs(baseFs, record) {
  const scoped = Object.create(baseFs);
  let captureHeldFd = false;
  let heldFd;
  scoped.openSync = (file, ...args) => {
    const fd = baseFs.openSync(file, ...args);
    if (captureHeldFd && heldFd === undefined) {
      heldFd = fd;
      record.heldFile = String(file);
    }
    return fd;
  };
  scoped.closeSync = fd => {
    if (fd === heldFd && record.failClose && !record.closeFailureObserved) {
      record.closeFailureObserved = true;
      record.closeFailureCode = 'EIO';
      throw Object.assign(new Error('generated descriptor-close fault'), { code: 'EIO' });
    }
    return baseFs.closeSync(fd);
  };
  scoped.mkdtempSync = prefix => {
    const created = baseFs.mkdtempSync(prefix);
    if (String(prefix).includes('encrypted-restore-')) record.quarantineRoot = created;
    return created;
  };
  return {
    fsImpl: scoped,
    async openHeldStream(dataset) {
      const entry = dataset.entries.find(item => !item.isDirectory);
      if (!entry) throw new Error('C07_CLOSURE_FIXTURE_HAS_NO_ENTRY');
      record.heldEntry = entry.name;
      captureHeldFd = true;
      try { record.heldStream = await dataset.openEntryReadStream(entry.name); }
      finally { captureHeldFd = false; }
      record.heldFd = heldFd;
      if (!Number.isInteger(heldFd)) throw new Error('C07_CLOSURE_HELD_FD_NOT_CAPTURED');
    }
  };
}

function installRealDatasetCloseFault() {
  jest.doMock('../lib/restore-encrypted-dataset', () => {
    const actual = jest.requireActual('../lib/restore-encrypted-dataset');
    return {
      ...actual,
      async openEncryptedRestoreDataset(options) {
        const record = {
          archive: path.basename(options.archivePath),
          scratchParent: options.scratchParent,
          failClose: closeControl.failNextClose,
          closeFailureObserved: false
        };
        closeControl.failNextClose = false;
        const scoped = instrumentDatasetFs(options.fsImpl || fs, record);
        const dataset = await actual.openEncryptedRestoreDataset({ ...options, fsImpl: scoped.fsImpl });
        record.originalHandleBranded = actual.isEncryptedRestoreDataset(dataset);
        record.entriesEncrypted = dataset.entries.every(entry => entry.isEncrypted);
        closeControl.records.push(record);
        if (record.failClose) await scoped.openHeldStream(dataset);
        return dataset;
      }
    };
  });
  fixturesFactory = require('./routes-backup-demo-fixtures').createRoutesBackupFixtures;
  ownerHarness = require('./helpers/backup-managed-owner-test-harness');
}

function createExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) {
      const task = new Promise((resolve, reject) => setImmediate(() => {
        try { Promise.resolve(fn()).then(resolve, reject); }
        catch (error) { reject(error); }
      }));
      pending.push(task);
      return task;
    },
    async settle() { await Promise.all(pending); }
  };
}

function safeResponse(response) {
  const body = response?.body || {};
  return {
    status: response?.status,
    code: body.code,
    success: body.success,
    idempotentReplay: body.idempotent_replay,
    statusValue: body.status,
    cleanupWarning: body.cleanup_warning?.code,
    keyAccountingWarning: body.key_accounting_warning?.code,
    filesWritten: Array.isArray(body.files_written) ? body.files_written.length : undefined
  };
}

function safeKeyStatus(value) {
  return value ? {
    state: value.state,
    revision: value.revision,
    recoveryRequired: value.recoveryRequired,
    operations: (value.operations || []).map(operation => ({ type: operation.type, phase: operation.phase, code: operation.code }))
  } : null;
}

async function getKeyStatus(client) {
  const result = await client.get('/api/backup/keys/status');
  return result.status === 200 ? result.body : null;
}

async function confirmedOperation(client, request) {
  const confirmed = await client.post('/api/backup/keys/confirm')
    .send({ request, password: OWNER_PASSWORD });
  if (confirmed.status !== 200 || typeof confirmed.body.grant !== 'string') {
    throw new Error(`C07_PUBLIC_CONFIRM_FAILED:${confirmed.body?.code || confirmed.status}`);
  }
  const operated = await client.post('/api/backup/keys/operations')
    .send({ request, grant: confirmed.body.grant });
  if (operated.status !== 200) throw new Error(`C07_PUBLIC_OPERATION_FAILED:${request.type}:${operated.body?.code || operated.status}`);
  return operated.body;
}

async function lifecycleSetup(mounted) {
  const client = mounted.client;
  const login = await mounted.loginOwner(client);
  if (login.status !== 200) throw new Error(`C07_NATIVE_LOGIN_FAILED:${login.status}`);
  const beforeInitialize = await getKeyStatus(client);
  if (beforeInitialize?.state !== 'not-initialized') {
    throw new Error(`C07_UNEXPECTED_INITIAL_STATE:${beforeInitialize?.state || 'unavailable'}`);
  }
  const initialize = await confirmedOperation(client, {
    opId: crypto.randomUUID(), expectedRevision: 0, type: 'INITIALIZE'
  });
  if (initialize.state !== 'ready') throw new Error('C07_INITIALIZE_FAILED');

  let status = await getKeyStatus(client);
  const keyId = crypto.randomUUID();
  await confirmedOperation(client, { opId: crypto.randomUUID(), expectedRevision: status.revision,
    type: 'CREATE_CANDIDATE', keyId });
  status = await getKeyStatus(client);
  const exported = await confirmedOperation(client, { opId: crypto.randomUUID(), expectedRevision: status.revision,
    type: 'EXPORT_RECOVERY', keyId, exportId: crypto.randomUUID() });
  status = await getKeyStatus(client);
  await confirmedOperation(client, { opId: crypto.randomUUID(), expectedRevision: status.revision,
    type: 'ACK_EXPORT', binding: exported.binding });
  status = await getKeyStatus(client);
  await confirmedOperation(client, { opId: crypto.randomUUID(), expectedRevision: status.revision,
    type: 'ACTIVATE_CANDIDATE', keyId });
  status = await getKeyStatus(client);
  const activeKey = status?.keys?.find(key => key.keyId === keyId && key.role === 'active');
  if (!activeKey || !Number.isSafeInteger(status.revision)) throw new Error('C07_ACTIVE_KEY_MISSING');
  return { keyId, activeKey, status };
}

function managedSelection(status, keyId) {
  const key = status?.keys?.find(candidate => candidate.keyId === keyId && candidate.role === 'active');
  if (!key || !Number.isSafeInteger(status.revision)) throw new Error('C07_FRESH_ACTIVE_SELECTION_MISSING');
  return { mode: 'managed-key', modelId: status.modelId, keyId, fingerprint: key.fingerprint,
    expectedRevision: status.revision };
}

async function restoreMaterialRequest(client, job, selection, phase) {
  const sourceSha256 = digest(Buffer.from(JSON.stringify(selection), 'utf8'));
  const request = { opId: crypto.randomUUID(), expectedRevision: selection.expectedRevision,
    type: 'RESTORE_MATERIAL', jobId: job.id, sha256: job.sha256, phase, sourceSha256 };
  const confirmed = await client.post('/api/backup/keys/confirm')
    .send({ request, password: OWNER_PASSWORD });
  if (confirmed.status !== 200 || typeof confirmed.body.grant !== 'string') {
    throw new Error(`C07_RESTORE_CONFIRM_FAILED:${confirmed.body?.code || confirmed.status}`);
  }
  return { managedKey: selection, keyConfirmation: { request, grant: confirmed.body.grant } };
}

function makeMounted(fixtures, trace) {
  const owner = ownerHarness.createProductionOwnerKeyService({ notesDir: fixtures.notesDir,
    rootDir: fixtures.testDir, fsImpl: fs, modelId: MODEL_ID, password: OWNER_PASSWORD,
    deliveryDirName: 'closure-recovery-delivery' });
  const backupKeys = Object.freeze({ ...owner.service,
    async withRestoreMaterial(...args) {
      trace.materialBindings.push({ phase: args[1]?.phase });
      return owner.service.withRestoreMaterial(...args);
    }
  });
  const dispatch = createExportDispatchQueue();
  const routeNow = Date.now();
  trace.routeNow = routeNow;
  const mounted = ownerHarness.mountProductionOwnerRoutePair(fixtures, owner, {
    backupKeys,
    nowFn: () => routeNow,
    setImmediateFn: dispatch.setImmediateFn,
    setIntervalFn: () => ({ unref() {} })
  });
  return { ...mounted, dispatch, observedService: owner.service };
}

function heldLifecycleFence(status) {
  return status?.state === 'recovery-required' && status.recoveryRequired === true &&
    status.operations?.some(operation => operation.type === 'LEASE_DECRYPT' && operation.phase === 'HOLD');
}

function retainedRoots(fixtures, mounted, job, record) {
  const names = job?.encryptedCleanupPending?.attempts?.map(item => item.name) || [];
  const roots = [
    path.join(fixtures.notesDir, 'auth', 'backup-keys'),
    path.join(fixtures.notesDir, 'auth', 'backup-lifecycle'),
    ...names.map(name => path.join(mounted.router.restoreStagingDir, name)),
    record?.quarantineRoot
  ].filter(Boolean);
  return [...new Set(roots)].filter(root => fs.existsSync(root));
}

function writeEvidence(reportPath, report) {
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}

async function runFaultScenario(faultPhase) {
  const trace = { scenario: faultPhase, materialBindings: [], http: {}, violations: [] };
  let mounted;
  let restarted;
  let job;
  let restartJob;
  let keyStatus;
  let restartKeyStatus;
  let preserve = true;
  const reportPath = path.join(createExternalFixtureScratch('backup-managed-restore-closure-', process.env.EXTERNAL_SCRATCH_PARENT),
    `backup-managed-restore-closure-${faultPhase}-${process.pid}.json`);
  const factoryStart = closeControl.records.length;

  try {
    fixture.resetFixtures();
    fs.chmodSync(fixture.testDir, 0o700);
    fs.chmodSync(fixture.notesDir, 0o700);
    fs.writeFileSync(path.join(fixture.notesDir, 'primary', 'config.json'), sourceConfig, { mode: 0o600 });
    mounted = makeMounted(fixture, trace);
    const lifecycle = await lifecycleSetup(mounted);
    trace.lifecycleKeyId = lifecycle.keyId;

    const exportStatus = await getKeyStatus(mounted.client);
    const exportSelection = managedSelection(exportStatus, trace.lifecycleKeyId);
    const queued = await mounted.client.post('/api/backup/export/jobs').send({ format_version: 2,
      terrariums: ['primary'], categories: ['core'], encryption: exportSelection });
    trace.http.exportAccepted = safeResponse(queued);
    if (queued.status !== 202) throw new Error(`C07_MANAGED_EXPORT_NOT_QUEUED:${queued.body?.code || queued.status}`);
    await mounted.dispatch.settle();
    const exportJob = mounted.router.backupExportJobs.get(queued.body.job_id);
    if (exportJob?.status !== 'ready' || !exportJob.path || !fs.existsSync(exportJob.path)) {
      throw new Error(`C07_MANAGED_EXPORT_NOT_READY:${exportJob?.error?.code || exportJob?.status}`);
    }

    fs.writeFileSync(path.join(fixture.notesDir, 'primary', 'config.json'), priorConfig, { mode: 0o600 });
    const upload = await mounted.client.post('/api/backup/restore/jobs').attach('archive', exportJob.path);
    trace.http.upload = safeResponse(upload);
    if (upload.status !== 201) throw new Error(`C07_RESTORE_UPLOAD_FAILED:${upload.body?.code || upload.status}`);
    job = upload.body;

    let status = await getKeyStatus(mounted.client);
    let previewSelection = managedSelection(status, trace.lifecycleKeyId);
    trace.previewSelectionStatusRevision = status.revision;
    const previewMaterial = await restoreMaterialRequest(mounted.client, job, previewSelection, 'preview');
    if (faultPhase === 'before-apply') closeControl.failNextClose = true;
    const preview = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/preview`).send(previewMaterial);
    trace.http.preview = safeResponse(preview);
    trace.previewSelectionRevision = previewSelection.expectedRevision;
    trace.previewJobState = mounted.router.restoreJobs.get(job.id)?.status;
    trace.previewCleanup = mounted.router.restoreJobs.get(job.id)?.encryptedCleanupPending || null;

    if (faultPhase === 'before-apply') {
      keyStatus = await getKeyStatus(mounted.client);
      trace.previewPostLeaseStatusRevision = keyStatus?.revision;
      trace.previewDecryptLeasesAfterRefresh = keyStatus?.operations?.filter(operation => operation.type === 'LEASE_DECRYPT').length || 0;
      const statusResponse = await mounted.client.get(`/api/backup/restore/jobs/${job.id}`);
      trace.http.jobGet = safeResponse(statusResponse);
      trace.jobStateAfterPreview = mounted.router.restoreJobs.get(job.id)?.status;
      trace.targetBytesUnchanged = fs.readFileSync(path.join(fixture.notesDir, 'primary', 'config.json')).equals(priorConfig);
    } else {
      status = await getKeyStatus(mounted.client);
      trace.previewPostLeaseStatusRevision = status?.revision;
      trace.previewDecryptLeasesAfterRefresh = status?.operations?.filter(operation => operation.type === 'LEASE_DECRYPT').length || 0;
      const applySelection = managedSelection(status, trace.lifecycleKeyId);
      trace.applySelectionRevision = applySelection.expectedRevision;
      trace.applySelectionStatusRevision = status.revision;
      const applyMaterial = await restoreMaterialRequest(mounted.client, job, applySelection, 'apply');
      closeControl.failNextClose = true;
      const applied = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`)
        .send({ ...applyMaterial, sha256: job.sha256, mode: 'overwrite' });
      trace.http.apply = safeResponse(applied);
      trace.applyState = mounted.router.restoreJobs.get(job.id)?.status;
      trace.applyCleanup = mounted.router.restoreJobs.get(job.id)?.encryptedCleanupPending || null;
      trace.externalAtomicHoldRetained = Boolean(mounted.router.restoreJobs.get(job.id)?.externalAtomicHold);
      trace.appliedBytesRetained = fs.readFileSync(path.join(fixture.notesDir, 'primary', 'config.json')).equals(sourceConfig);

      const applyCallsBeforeReplay = trace.materialBindings.length;
      const replay = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`)
        .send({ sha256: job.sha256, mode: 'overwrite' });
      trace.http.replay = safeResponse(replay);
      trace.noMaterialOnTerminalReplay = trace.materialBindings.length === applyCallsBeforeReplay;
      keyStatus = await getKeyStatus(mounted.client);
      const statusResponse = await mounted.client.get(`/api/backup/restore/jobs/${job.id}`);
      trace.http.jobGet = safeResponse(statusResponse);
    }

    trace.keyStatus = safeKeyStatus(keyStatus);
    job = mounted.router.restoreJobs.get(job.id) || job;
    const records = closeControl.records.slice(factoryStart);
    trace.datasetFactories = records.length;
    trace.datasetRecords = records.map(record => ({
      entry: record.heldEntry,
      originalHandleBranded: record.originalHandleBranded,
      entriesEncrypted: record.entriesEncrypted,
      closeFailureObserved: record.closeFailureObserved,
      closeFailureCode: record.closeFailureCode,
      closeUnsettledPathRetained: Boolean(record.quarantineRoot && fs.existsSync(record.quarantineRoot))
    }));
    trace.leasePhases = trace.materialBindings.map(binding => binding.phase);
    trace.cleanupAttemptQuiescence = job?.encryptedCleanupPending?.attempts?.map(item => item.quiescent) || [];
    trace.retainedRoots = retainedRoots(fixture, mounted, job, records.find(record => record.failClose));

    await mounted.close();
    mounted = undefined;
    const restartedOwner = ownerHarness.createProductionOwnerKeyService({ notesDir: fixture.notesDir,
      rootDir: fixture.testDir, fsImpl: fs, modelId: MODEL_ID, password: OWNER_PASSWORD,
      deliveryDirName: 'closure-recovery-delivery' });
    restarted = ownerHarness.mountProductionOwnerRoutePair(fixture, restartedOwner, {
      nowFn: () => trace.routeNow,
      setImmediateFn: fn => setImmediate(fn), setIntervalFn: () => ({ unref() {} })
    });
    const relogin = await restarted.loginOwner(restarted.client);
    trace.restartLoginStatus = relogin.status;
    restartKeyStatus = await getKeyStatus(restarted.client);
    trace.restartKeyStatus = safeKeyStatus(restartKeyStatus);
    const getAfterRestart = await restarted.client.get(`/api/backup/restore/jobs/${job.id}`);
    trace.http.jobGetAfterRestart = safeResponse(getAfterRestart);
    restartJob = restarted.router.restoreJobs.get(job.id);
    trace.cleanupAttemptQuiescenceAfterRestart = restartJob?.encryptedCleanupPending?.attempts?.map(item => item.quiescent) || [];
    trace.externalAtomicHoldRetainedAfterRestart = Boolean(restartJob?.externalAtomicHold);
    trace.datasetFactoriesAfterRestart = closeControl.records.length - factoryStart;
    trace.materialBindingsAfterRestart = trace.materialBindings.map(binding => binding.phase);
    trace.retainedRootsAfterRestart = retainedRoots(fixture, restarted, restartJob, closeControl.records.slice(factoryStart).find(record => record.failClose));
  } finally {
    if (mounted) {
      try { await mounted.close(); } catch (_) { trace.closeServiceError = true; }
    }
    if (restarted) {
      try { await restarted.close(); } catch (_) { trace.closeRestartedServiceError = true; }
    }
    const records = closeControl.records.slice(factoryStart);
    const faultRecord = records.find(record => record.failClose);
    trace.injectedCloseFailure = Boolean(faultRecord?.closeFailureObserved);
    trace.heldFdReleasedAfterEvidence = false;
    trace.persistedReportPath = reportPath;
    preserveFixture = preserve;
    writeEvidence(reportPath, {
      version: 1,
      scenario: faultPhase,
      fixtureRoot: fixture.testDir,
      retainedRoots: trace.retainedRootsAfterRestart || trace.retainedRoots || [],
      observations: trace,
      secretMaterialIncluded: false
    });
    if (faultRecord?.closeFailureObserved && Number.isInteger(faultRecord.heldFd)) {
      try { fs.closeSync(faultRecord.heldFd); trace.heldFdReleasedAfterEvidence = true; }
      catch (_) { trace.heldFdReleasedAfterEvidence = false; }
      writeEvidence(reportPath, {
        version: 1,
        scenario: faultPhase,
        fixtureRoot: fixture.testDir,
        retainedRoots: trace.retainedRootsAfterRestart || trace.retainedRoots || [],
        observations: trace,
        secretMaterialIncluded: false
      });
    }
    console.info(`[C07 restore-close evidence] ${path.basename(path.dirname(reportPath))}/${path.basename(reportPath)}`);
  }

  const faultRecord = closeControl.records.slice(factoryStart).find(record => record.failClose);
  const expectedFactories = faultPhase === 'before-apply' ? 1 : 2;
  if (!faultRecord?.closeFailureObserved) trace.violations.push('real quarantine stream close failure was not observed');
  if (faultRecord?.closeFailureCode !== 'EIO') trace.violations.push('close failure did not preserve the injected EIO causal result');
  if (!faultRecord?.originalHandleBranded || !faultRecord.entriesEncrypted) trace.violations.push('factory did not return the original branded real encrypted dataset');
  if (trace.datasetFactories !== expectedFactories) trace.violations.push(`unexpected dataset factory count ${trace.datasetFactories}; expected ${expectedFactories}`);
  if (!trace.cleanupAttemptQuiescence?.includes(false)) trace.violations.push('attempt cleanup did not retain quiescent:false');
  if (!trace.cleanupAttemptQuiescenceAfterRestart?.includes(false)) trace.violations.push('restart did not retain the unsettled cleanup attempt');
  if (!heldLifecycleFence(keyStatus) || !heldLifecycleFence(restartKeyStatus)) {
    trace.violations.push('managed decrypt lease HOLD/recovery-required fence did not persist across service restart');
  }
  if (!trace.retainedRootsAfterRestart?.some(root => root.endsWith('backup-keys')) ||
      !trace.retainedRootsAfterRestart?.some(root => root.endsWith('backup-lifecycle')) ||
      !trace.retainedRootsAfterRestart?.some(root => root.includes('restore-attempt-')) ||
      !trace.retainedRootsAfterRestart?.some(root => root.includes('encrypted-restore-'))) {
    trace.violations.push('protected lifecycle and unsettled dataset roots were not retained');
  }
  if (trace.restartLoginStatus !== 200) trace.violations.push('fresh native Owner session did not authenticate after restart');
  if (trace.datasetFactoriesAfterRestart !== expectedFactories ||
      trace.materialBindingsAfterRestart?.length !== expectedFactories) {
    trace.violations.push('restart caused an automatic dataset reopen or managed-material retry');
  }

  if (faultPhase === 'before-apply') {
    if (trace.http.preview?.cleanupWarning !== 'RESTORE_DATASET_UNSETTLED') trace.violations.push('preview did not expose separate dataset cleanup warning');
    if (trace.http.preview?.status !== 503 || trace.http.preview?.code !== 'BACKUP_KEY_ACCOUNTING_UNCERTAIN') {
      trace.violations.push('pre-apply unsettled managed lease did not return accounting uncertainty');
    }
    if (trace.previewSelectionRevision !== trace.previewSelectionStatusRevision) trace.violations.push('preview selection was not bound to the exact current key status revision');
    if (trace.jobStateAfterPreview !== 'previewed' || !trace.targetBytesUnchanged) {
      trace.violations.push('pre-apply unsettled cleanup changed the restore result/data');
    }
    if (trace.leasePhases?.join(',') !== 'preview') trace.violations.push('pre-apply scenario retried or fell back to another material phase');
  } else {
    if (trace.previewSelectionRevision !== trace.previewSelectionStatusRevision ||
        trace.applySelectionRevision !== trace.applySelectionStatusRevision ||
        trace.previewDecryptLeasesAfterRefresh < 1) trace.violations.push('apply selection was not rebound from fresh post-preview key status');
    if (trace.http.apply?.status !== 200 || trace.http.apply?.success !== true || trace.applyState !== 'applied' || !trace.appliedBytesRetained) {
      trace.violations.push('already-applied restore result/data were not preserved');
    }
    if (trace.http.apply?.cleanupWarning !== 'RESTORE_DATASET_UNSETTLED' ||
        trace.http.apply?.keyAccountingWarning !== 'BACKUP_KEY_ACCOUNTING_UNCERTAIN') {
      trace.violations.push('apply did not expose separate cleanup and key-accounting warnings');
    }
    if (trace.http.replay?.idempotentReplay !== true ||
        trace.http.replay?.keyAccountingWarning !== 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' ||
        trace.http.replay?.cleanupWarning !== 'RESTORE_DATASET_UNSETTLED') {
      trace.violations.push('keyless terminal replay did not preserve both warnings');
    }
    if (!trace.http.jobGet?.keyAccountingWarning || !trace.http.jobGetAfterRestart?.cleanupWarning ||
        !trace.http.jobGetAfterRestart?.keyAccountingWarning) {
      trace.violations.push('GET/status did not persist both warnings across restart');
    }
    if (!trace.externalAtomicHoldRetained) trace.violations.push('external atomic hold was cleared despite unsettled dataset closure');
    if (!trace.externalAtomicHoldRetainedAfterRestart) trace.violations.push('external atomic hold did not survive service/route restart');
    if (!trace.noMaterialOnTerminalReplay || trace.leasePhases?.join(',') !== 'preview,apply') {
      trace.violations.push('terminal replay caused an automatic retry or material fallback');
    }
  }

  writeEvidence(reportPath, {
    version: 1,
    scenario: faultPhase,
    fixtureRoot: fixture.testDir,
    retainedRoots: trace.retainedRootsAfterRestart || trace.retainedRoots || [],
    observations: trace,
    violations: trace.violations,
    secretMaterialIncluded: false
  });
  expect(trace.violations).toEqual([]);
}

async function runHealthyControl() {
  const trace = { materialBindings: [] };
  let mounted;
  try {
    fixture.resetFixtures();
    fs.chmodSync(fixture.testDir, 0o700);
    fs.chmodSync(fixture.notesDir, 0o700);
    fs.writeFileSync(path.join(fixture.notesDir, 'primary', 'config.json'), sourceConfig, { mode: 0o600 });
    mounted = makeMounted(fixture, trace);
    const lifecycle = await lifecycleSetup(mounted);
    trace.lifecycleKeyId = lifecycle.keyId;
    const status = await getKeyStatus(mounted.client);
    const queued = await mounted.client.post('/api/backup/export/jobs').send({ format_version: 2,
      terrariums: ['primary'], categories: ['core'], encryption: managedSelection(status, trace.lifecycleKeyId) });
    expect(queued.status).toBe(202);
    await mounted.dispatch.settle();
    const exportJob = mounted.router.backupExportJobs.get(queued.body.job_id);
    expect(exportJob.status).toBe('ready');
    fs.writeFileSync(path.join(fixture.notesDir, 'primary', 'config.json'), priorConfig, { mode: 0o600 });
    const uploaded = await mounted.client.post('/api/backup/restore/jobs').attach('archive', exportJob.path);
    expect(uploaded.status).toBe(201);
    let keyStatus = await getKeyStatus(mounted.client);
    const previewSelection = managedSelection(keyStatus, trace.lifecycleKeyId);
    const previewMaterial = await restoreMaterialRequest(mounted.client, uploaded.body, previewSelection, 'preview');
    const preview = await mounted.client.post(`/api/backup/restore/jobs/${uploaded.body.id}/preview`).send(previewMaterial);
    expect(preview.status).toBe(200);
    expect(preview.body.cleanup_warning).toBeUndefined();
    keyStatus = await getKeyStatus(mounted.client);
    expect(keyStatus.operations.filter(operation => operation.type === 'LEASE_DECRYPT')).toHaveLength(1);
    const applySelection = managedSelection(keyStatus, trace.lifecycleKeyId);
    expect(applySelection.expectedRevision).toBe(keyStatus.revision);
    const applyMaterial = await restoreMaterialRequest(mounted.client, uploaded.body, applySelection, 'apply');
    const applied = await mounted.client.post(`/api/backup/restore/jobs/${uploaded.body.id}/apply`)
      .send({ ...applyMaterial, sha256: uploaded.body.sha256, mode: 'overwrite' });
    expect(applied.status).toBe(200);
    expect(applied.body.success).toBe(true);
    expect(applied.body.cleanup_warning).toBeUndefined();
    expect(applied.body.key_accounting_warning).toBeUndefined();
    expect(mounted.router.restoreJobs.get(uploaded.body.id).status).toBe('applied');
    expect(fs.readFileSync(path.join(fixture.notesDir, 'primary', 'config.json'))).toEqual(sourceConfig);
    const finalStatus = await getKeyStatus(mounted.client);
    expect(finalStatus.state).toBe('ready');
    expect(finalStatus.recoveryRequired).toBe(false);
    expect(finalStatus.operations.filter(operation => operation.type === 'LEASE_DECRYPT')).toHaveLength(2);
    expect(trace.materialBindings.map(binding => binding.phase)).toEqual(['preview', 'apply']);
  } finally {
    await mounted?.close();
  }
}

beforeAll(() => installRealDatasetCloseFault());
beforeEach(() => {
  fixture = fixturesFactory('backup_managed_restore_closure');
  preserveFixture = false;
  closeControl.failNextClose = false;
  closeControl.records = [];
});
afterEach(() => {
  if (!preserveFixture && fixture) fixture.cleanTestDir();
});

test('healthy authenticated managed restore closes the real C06 dataset and completes both C07 leases', async () => {
  await runHealthyControl();
}, 15000);

test('real dataset close quiescent:false before apply must retain the managed key lifecycle fence', async () => {
  await runFaultScenario('before-apply');
}, 15000);

test('real dataset close quiescent:false after apply must preserve applied data, warnings, and the managed key fence', async () => {
  await runFaultScenario('after-apply');
}, 15000);
