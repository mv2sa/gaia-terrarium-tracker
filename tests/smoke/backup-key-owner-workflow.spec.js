const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { startWeightFixture } = require('./ex04-fixture');
const { createBackupOwnerExternalRoot, validateBackupOwnerExternalRoot } = require('../helpers/backup-owner-external-root');

const owner = Object.freeze({ username: 'C07Owner', email: 'c07-owner@example.test', password: 'synthetic-owner-password-2026' });
const modelId = '90000000-0000-4000-8000-000000000001';

function saveEnvironment(names) {
  return Object.fromEntries(names.map(name => [name, process.env[name]]));
}

function restoreEnvironment(previous) {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function sourceKeyRootPresence(fixtureRoot) {
  if (!fixtureRoot) return { protected: false, lifecycle: false };
  return {
    protected: fs.existsSync(path.join(fixtureRoot, 'notes', 'auth', 'backup-keys')),
    lifecycle: fs.existsSync(path.join(fixtureRoot, 'notes', 'auth', 'backup-lifecycle'))
  };
}

async function expectOwnerOperationSuccess(page, expectedOperationType) {
  const result = await page.waitForResponse(item => item.request().method() === 'POST'
    && new URL(item.url()).pathname === '/api/backup/keys/operations');
  let actionType = null;
  let expectedRevision = null;
  try {
    const request = result.request().postDataJSON()?.request;
    actionType = typeof request?.type === 'string' ? request.type : null;
    expectedRevision = request?.expectedRevision;
  } catch { /* Missing request metadata fails the assertions below. */ }
  expect(actionType).toBe(expectedOperationType);
  expect(Number.isSafeInteger(expectedRevision)).toBe(true);
  let fixedCode = 'none';
  if (result.status() !== 200) {
    const body = await result.json().catch(() => ({}));
    if (typeof body.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.code)) fixedCode = body.code;
  }
  expect(result.status(), `${expectedOperationType} revision ${expectedRevision} returned code ${fixedCode}`).toBe(200);
}

async function submitKeyAction(page, label, { acknowledge = false, expectedOperationType = null } = {}) {
  await page.locator('#backup-key-actions').getByRole('button', { name: label, exact: true }).click();
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  if (acknowledge) await page.locator('#backup-key-ack-check').check();
  await page.locator('#backup-key-password').fill(owner.password);
  const operationResponse = expectedOperationType
    ? expectOwnerOperationSuccess(page, expectedOperationType)
    : null;
  await page.locator('#backup-key-confirm-submit').click();
  if (operationResponse) await operationResponse;
  await expect(page.locator('#backup-key-confirmation')).toBeHidden();
}

async function downloadRecoveryFile(page, buttonName, custodyDirectory, suffix) {
  const downloadWait = page.waitForEvent('download');
  await page.locator('#backup-key-inventory').getByRole('button', { name: buttonName, exact: true }).click();
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  await page.locator('#backup-key-password').fill(owner.password);
  await page.locator('#backup-key-confirm-submit').click();
  const download = await downloadWait;
  expect(download.suggestedFilename()).toBe('backup-recovery-key.json');
  const savedPath = path.join(custodyDirectory, `synthetic-recovery-${suffix}.json`);
  await download.saveAs(savedPath);
  fs.chmodSync(savedPath, 0o600);
  await expect(page.locator('#backup-key-confirmation')).toBeHidden();
  return savedPath;
}

async function previewManagedArchive(page, keyId, evidence) {
  const source = page.locator('[name="restore-material-source"][value="managed-key"]');
  await source.check();
  await page.locator('#restore-managed-key').selectOption(keyId);
  await page.locator('#restore-mode').selectOption('overwrite');
  const response = page.waitForResponse(item => item.request().method() === 'POST'
    && new URL(item.url()).pathname.endsWith('/preview'));
  await page.locator('#btn-restore-dry-run').click();
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  await page.locator('#backup-key-password').fill(owner.password);
  await page.locator('#backup-key-confirm-submit').click();
  const previewResponse = await response;
  const previewBody = await previewResponse.json().catch(() => ({}));
  const previewCode = typeof previewBody.code === 'string' ? previewBody.code : 'none';
  expect(previewResponse.ok(), `restore preview returned status ${previewResponse.status()} (${previewCode})`).toBe(true);
  const request = evidence.restoreRequests.at(-1);
  expect(request?.path).toMatch(/\/preview$/);
  expect(request?.source).toMatchObject({ mode: 'managed-key', keyId });
  expect(request?.confirmation).toMatchObject({ type: 'RESTORE_MATERIAL', phase: 'preview', sha256: request.sha256 });
  expect(evidence.materialConfirmations.at(-1)).toEqual(request.confirmation);
  await expect(page.locator('#restore-preview-output')).toContainText('Checksum verification: passed');
  await expect(page.locator('#restore-passphrase')).toHaveValue('');
  await expect(page.locator('#restore-recovery-file')).toHaveValue('');
}

async function applyManagedArchive(page, keyId, evidence) {
  await page.locator('[name="restore-material-source"][value="managed-key"]').check();
  await page.locator('#restore-managed-key').selectOption(keyId);
  await page.locator('#restore-mode').selectOption('overwrite');
  await page.locator('#btn-restore-apply').click();
  await expect(page.getByRole('dialog', { name: 'Apply this staged restore?' })).toBeVisible();
  await page.locator('#system-dialog-confirm').click();
  const discardSettings = page.getByRole('dialog', { name: 'Discard unsaved Settings changes?' });
  const nextStep = await Promise.race([
    page.locator('#backup-key-confirmation').waitFor({ state: 'visible' }).then(() => 'owner-confirmation'),
    discardSettings.waitFor({ state: 'visible' }).then(() => 'settings-discard')
  ]);
  if (nextStep === 'settings-discard') {
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  }
  const response = page.waitForResponse(item => item.request().method() === 'POST'
    && new URL(item.url()).pathname.endsWith('/apply'));
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  await page.locator('#backup-key-password').fill(owner.password);
  await page.locator('#backup-key-confirm-submit').click();
  const applyResponse = await response;
  const applyBody = await applyResponse.json().catch(() => ({}));
  const applyCode = typeof applyBody.code === 'string' ? applyBody.code : 'none';
  expect(applyResponse.ok(), `restore apply returned status ${applyResponse.status()} (${applyCode})`).toBe(true);
  const request = evidence.restoreRequests.at(-1);
  expect(request?.path).toMatch(/\/apply$/);
  expect(request?.source).toMatchObject({ mode: 'managed-key', keyId });
  expect(request?.confirmation).toMatchObject({ type: 'RESTORE_MATERIAL', phase: 'apply', sha256: request.sha256 });
  expect(evidence.materialConfirmations.at(-1)).toEqual(request.confirmation);
  await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
  await expect(page.locator('#restore-passphrase')).toHaveValue('');
  await expect(page.locator('#restore-recovery-file')).toHaveValue('');
}

let pendingCleanup;

test.afterEach(async ({}, testInfo) => {
  const cleanup = pendingCleanup;
  pendingCleanup = undefined;
  if (!cleanup) return;
  let contextCloseError = null;
  let fixtureStopError = null;
  try { await cleanup.context?.close(); }
  catch (error) { contextCloseError = error; }
  try {
    cleanup.fixtureStopOutcome = await cleanup.fixture?.stop({
      preserveRoot: !cleanup.runPassed || Boolean(contextCloseError),
      preserveRootIf: () => !cleanup.runPassed || testInfo.status !== testInfo.expectedStatus || Boolean(contextCloseError)
    });
  } catch (error) { fixtureStopError = error; }
  finally { restoreEnvironment(cleanup.previousEnvironment); }

  const cleanupSucceeded = !contextCloseError && !fixtureStopError;
  if (cleanup.runPassed && testInfo.status === testInfo.expectedStatus && cleanupSucceeded) {
    if (!cleanup.fixtureStopOutcome || cleanup.fixtureStopOutcome.lifecycleStatus !== 'drained' ||
        cleanup.fixtureStopOutcome.rootRemoved !== true || cleanup.fixtureStopOutcome.rootPreserved !== false) {
      throw new Error('EX04_OWNER_SMOKE_CLEANUP_UNCERTAIN');
    }
    validateBackupOwnerExternalRoot(cleanup.temporary, 'smoke-c07-owner-');
    fs.rmSync(cleanup.temporary, { recursive: true, force: false });
    console.log(`C07_OWNER_SMOKE_ROOTS status=drained source=${cleanup.fixtureStopOutcome.fixtureRoot} sourceRemoved=true protected=${cleanup.sourceKeyRoots?.protected} lifecycle=${cleanup.sourceKeyRoots?.lifecycle} custody=${cleanup.temporary} custodyRemoved=true`);
    return;
  }

  const cleanupCode = fixtureStopError?.code || cleanup.startupError?.cleanupFailureCode ||
    (contextCloseError ? 'EX04_CONTEXT_CLOSE_FAILED' : 'none');
  const keyRoots = sourceKeyRootPresence(cleanup.fixtureRoot);
  console.error(`Preserving failed synthetic C07 Owner smoke roots: custody=${cleanup.temporary}; source=${cleanup.fixtureRoot || 'unknown'}; protected=${keyRoots.protected}; lifecycle=${keyRoots.lifecycle}; cleanup=${cleanupCode}`);
  if (cleanup.runPassed && testInfo.status === testInfo.expectedStatus) {
    throw contextCloseError || fixtureStopError || new Error('EX04_OWNER_SMOKE_CLEANUP_UNCERTAIN');
  }
});

test('real Owner session completes recovery setup, managed export, restore, rotation, and loss without fallback', async ({ browser }) => {
  const temporary = createBackupOwnerExternalRoot('smoke-c07-owner-');
  const deliveryDirectory = path.join(temporary, 'delivery');
  const custodyDirectory = path.join(temporary, 'custody');
  fs.mkdirSync(custodyDirectory, { mode: 0o700 });
  const envNames = ['BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID', 'BACKUP_KEY_RECOVERY_DELIVERY_DIR'];
  const previousEnvironment = saveEnvironment(envNames);
  Object.assign(process.env, {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: modelId,
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: deliveryDirectory
  });
  let fixture;
  let context;
  let page;
  let archiveA = null;
  let archiveB = null;
  const keyRequests = [];
  const managedSelections = [];
  const browserErrors = [];
  const evidence = { materialConfirmations: [], restoreRequests: [], restoreResponses: [] };
  const cleanup = { temporary, previousEnvironment, fixture: null, fixtureRoot: null,
    context: null, startupError: null, fixtureStopOutcome: null, runPassed: false };
  pendingCleanup = cleanup;
  try {
    fixture = await startWeightFixture({ sensorMap: true, externalSourceRoot: true, experimentalFeatures: true });
    cleanup.fixture = fixture;
    cleanup.fixtureRoot = fixture.fixtureRoot;
    context = await browser.newContext({ baseURL: fixture.baseURL, acceptDownloads: true });
    cleanup.context = context;
    await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') browserErrors.push(message.text()); });
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/backup/keys/')) keyRequests.push({ path: url.pathname, method: request.method() });
      if (url.pathname === '/api/backup/export/jobs' && request.method() === 'POST') {
        const body = request.postDataJSON();
        if (body.encryption?.mode === 'managed-key') managedSelections.push({ ...body.encryption });
      }
      if (url.pathname === '/api/backup/keys/confirm' && request.method() === 'POST') {
        const body = request.postDataJSON();
        if (body.request?.type === 'RESTORE_MATERIAL') evidence.materialConfirmations.push({ ...body.request });
      }
      if (/^\/api\/backup\/restore\/jobs\/[^/]+\/(?:preview|apply)$/.test(url.pathname) && request.method() === 'POST') {
        const body = request.postDataJSON();
        evidence.restoreRequests.push({ path: url.pathname, sha256: body.sha256, mode: body.mode,
          source: Object.hasOwn(body, 'managedKey') ? { ...body.managedKey } : Object.hasOwn(body, 'recoveryFile') ? 'recovery-file' : Object.hasOwn(body, 'passphrase') ? 'passphrase' : 'none',
          confirmation: body.keyConfirmation?.request ? { ...body.keyConfirmation.request } : null });
      }
    });
    page.on('response', async item => {
      const pathname = new URL(item.url()).pathname;
      if (!/^\/api\/backup\/restore\/jobs\/[^/]+\/(?:preview|apply)$/.test(pathname)) return;
      const body = await item.json().catch(() => ({}));
      evidence.restoreResponses.push({ path: pathname, status: item.status(), code: typeof body.code === 'string' ? body.code : null });
    });

    await page.goto('/login', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#auth-form')).toBeVisible();
    await page.locator('#setupToken').fill(await fixture.command('token'));
    await page.locator('#username').fill(owner.username);
    await page.locator('#email').fill(owner.email);
    await page.locator('#password').fill(owner.password);
    await page.locator('#confirmPassword').fill(owner.password);
    await page.locator('#submit').click();
    await page.waitForURL(url => url.pathname === '/', { timeout: 10000 });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#backup-key-status')).toContainText('not initialized');
    expect(keyRequests.filter(call => call.method === 'POST')).toHaveLength(0);

    await submitKeyAction(page, 'Initialize protected key storage');
    await expect(page.locator('#backup-key-status')).toContainText('no active managed key');
    await submitKeyAction(page, 'Create recovery key');
    await expect(page.locator('#backup-key-actions')).toContainText('Publish recovery file');
    await submitKeyAction(page, 'Publish recovery file', { expectedOperationType: 'EXPORT_RECOVERY' });
    await expect(page.locator('#backup-key-actions')).toContainText('Acknowledge this recovery file');
    await downloadRecoveryFile(page, 'Download recovery file', custodyDirectory, 'generation-1');
    await expect(page.locator('#backup-key-inventory')).toContainText('awaiting the Owner’s explicit acknowledgement');
    await submitKeyAction(page, 'Acknowledge this recovery file', { acknowledge: true });
    await expect(page.locator('#backup-key-actions')).toContainText('Activate recovery key');
    await submitKeyAction(page, 'Activate recovery key');
    await expect(page.locator('[name="backup-encryption-mode"][value="managed-key"]')).toBeEnabled();
    await expect(page.locator('#backup-key-inventory')).toContainText('Generation 1 · Active');

    const managedChoice = page.locator('[name="backup-encryption-mode"][value="managed-key"]');
    await managedChoice.check();
    await expect(page.locator('#backup-encryption-summary')).toContainText('Selected: encrypted ZIP');
    const exportDownloadWait = page.waitForEvent('download');
    await page.locator('#btn-download-backup').click();
    const encryptedDownload = await exportDownloadWait;
    expect(managedSelections).toHaveLength(1);
    expect(managedSelections[0]).toMatchObject({ mode: 'managed-key', modelId, keyId: expect.any(String),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), expectedRevision: expect.any(Number) });
    archiveA = fs.readFileSync(await encryptedDownload.path());

    await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-managed-backup.zip', mimeType: 'application/zip', buffer: archiveA });
    await previewManagedArchive(page, managedSelections[0].keyId, evidence);
    await applyManagedArchive(page, managedSelections[0].keyId, evidence);

    await submitKeyAction(page, 'Create rotation candidate');
    await expect(page.locator('#backup-key-status')).toContainText('Rotation in progress');
    await expect(page.locator('#backup-key-status')).toContainText('remains selected for future encryption');
    await submitKeyAction(page, 'Publish recovery file', { expectedOperationType: 'EXPORT_RECOVERY' });
    await downloadRecoveryFile(page, 'Download recovery file', custodyDirectory, 'generation-2');
    await submitKeyAction(page, 'Acknowledge this recovery file', { acknowledge: true });
    await submitKeyAction(page, 'Activate rotation candidate', { acknowledge: true });
    await expect(page.locator('#backup-key-inventory')).toContainText('Generation 1 · Decrypt-only historical key');
    await expect(page.locator('#backup-key-inventory')).toContainText('Generation 2 · Active');
    await page.locator('[name="restore-material-source"][value="managed-key"]').check();
    await expect(page.locator('#restore-managed-key')).toContainText('Generation 1');

    await expect(page.locator('#btn-download-backup')).toBeEnabled();
    const secondExportWait = page.waitForEvent('download');
    await page.locator('#btn-download-backup').click();
    const secondDownload = await secondExportWait;
    expect(managedSelections).toHaveLength(2);
    expect(managedSelections[1].keyId).not.toBe(managedSelections[0].keyId);
    archiveB = fs.readFileSync(await secondDownload.path());

    await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-managed-backup-again.zip', mimeType: 'application/zip', buffer: archiveA });
    await previewManagedArchive(page, managedSelections[0].keyId, evidence);
    await applyManagedArchive(page, managedSelections[0].keyId, evidence);

    await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-managed-backup-k2.zip', mimeType: 'application/zip', buffer: archiveB });
    await previewManagedArchive(page, managedSelections[1].keyId, evidence);
    await applyManagedArchive(page, managedSelections[1].keyId, evidence);

    await submitKeyAction(page, 'Report active key lost', { acknowledge: true });
    await expect(page.locator('#backup-key-status')).toContainText('No older key is selected automatically');
    await expect(managedChoice).toBeDisabled();
    await expect(page.locator('#btn-download-backup')).toBeDisabled();
    await expect(page.locator('#backup-encryption-summary')).toContainText('will not fall back to plaintext');
    expect(keyRequests.some(call => call.path.endsWith('/confirm') && call.method === 'POST')).toBe(true);
    await expect(page.locator('#backup-key-password')).toHaveValue('');
    await expect(page.locator('#restore-passphrase')).toHaveValue('');
    await expect(page.locator('#restore-recovery-file')).toHaveValue('');
    const secretLeak = await page.evaluate(() => {
      const text = document.body.textContent || '';
      const attributes = [...document.querySelectorAll('*')].flatMap(node => [...node.attributes].map(attribute => attribute.value));
      const storage = JSON.stringify([localStorage, sessionStorage].map(store =>
        Object.keys(store).map(key => [key, store.getItem(key)])));
      return { textHasPassword: text.includes('synthetic-owner-password-2026'), attributeHasPassword: attributes.some(value => value.includes('synthetic-owner-password-2026')),
        storageHasPassword: storage.includes('synthetic-owner-password-2026') };
    });
    expect(secretLeak).toEqual({ textHasPassword: false, attributeHasPassword: false, storageHasPassword: false });
    expect(browserErrors).toEqual([]);
    cleanup.sourceKeyRoots = sourceKeyRootPresence(cleanup.fixtureRoot);
    expect(cleanup.sourceKeyRoots).toEqual({ protected: true, lifecycle: true });
    cleanup.runPassed = true;
  } catch (error) {
    cleanup.fixtureRoot ||= error?.fixtureRoot;
    cleanup.startupError = error;
    throw error;
  } finally {
    if (archiveA) archiveA.fill(0);
    if (archiveB) archiveB.fill(0);
  }
});
