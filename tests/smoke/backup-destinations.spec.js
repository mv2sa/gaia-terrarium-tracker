const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { listZipEntries, readZipEntryBuffer } = require('../../lib/archive-helper');
const { startWeightFixture } = require('./ex04-fixture');
const { createBackupOwnerExternalRoot, validateBackupOwnerExternalRoot } = require('../helpers/backup-owner-external-root');

const owner = Object.freeze({ username: 'C09Owner', email: 'c09-owner@example.test', password: 'synthetic-c09-owner-password-2026' });
const modelId = '90000000-0000-4000-8000-000000000009';
const OBSERVATION_ROW = Buffer.from('{"timestamp":"2026-01-01T12:00:00Z","resident_sighted":false,"resident_notes":"synthetic C09 source sentinel"}\r\n\r\n');
const RESPONSIVE_WHEEL_DELTA = 200;
const RESPONSIVE_WHEEL_TOLERANCE = 50;
const RESPONSIVE_WHEEL_HEADROOM = RESPONSIVE_WHEEL_DELTA + RESPONSIVE_WHEEL_TOLERANCE;

async function responsiveViewportState(page) {
  return page.evaluate(async () => {
    const snapshot = () => {
      const scroller = document.scrollingElement;
      const panel = document.querySelector('#backup-destinations');
      const rect = panel.getBoundingClientRect();
      return {
        scrollY: Math.round(window.scrollY),
        maxScrollY: Math.max(0, scroller.scrollHeight - window.innerHeight),
        scrollHeight: scroller.scrollHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        panelLeft: Math.round(rect.left),
        panelRight: Math.round(rect.right),
        panelTop: Math.round(rect.top),
        panelBottom: Math.round(rect.bottom)
      };
    };
    const first = snapshot();
    await new Promise(resolve => requestAnimationFrame(resolve));
    const second = snapshot();
    await new Promise(resolve => requestAnimationFrame(resolve));
    const third = snapshot();
    return {
      ...third,
      settled: first.scrollY === second.scrollY && second.scrollY === third.scrollY
        && first.maxScrollY === second.maxScrollY && second.maxScrollY === third.maxScrollY
        && first.scrollHeight === second.scrollHeight && second.scrollHeight === third.scrollHeight
        && first.panelTop === second.panelTop && second.panelTop === third.panelTop
        && first.panelBottom === second.panelBottom && second.panelBottom === third.panelBottom
        && first.panelLeft === second.panelLeft && second.panelLeft === third.panelLeft
        && first.panelRight === second.panelRight && second.panelRight === third.panelRight
    };
  });
}

async function waitForResponsiveViewport(page) {
  await expect.poll(async () => (await responsiveViewportState(page)).settled).toBe(true);
  const state = await responsiveViewportState(page);
  expect(state.settled).toBe(true);
  return state;
}

async function placePanelWithWheelHeadroom(page, panel) {
  await panel.scrollIntoViewIfNeeded();
  await waitForResponsiveViewport(page);
  const placement = await page.evaluate(headroom => {
    const node = document.querySelector('#backup-destinations');
    const scroller = document.scrollingElement;
    const rect = node.getBoundingClientRect();
    const maxScrollY = Math.max(0, scroller.scrollHeight - window.innerHeight);
    const documentCenter = window.scrollY + rect.top + rect.height / 2;
    const desiredScrollY = documentCenter - window.innerHeight / 2;
    if (maxScrollY < headroom * 2) return { possible: false, maxScrollY, desiredScrollY };
    const targetScrollY = Math.max(headroom, Math.min(maxScrollY - headroom, desiredScrollY));
    window.scrollTo({ top: targetScrollY, behavior: 'instant' });
    return { possible: true, maxScrollY, targetScrollY };
  }, RESPONSIVE_WHEEL_HEADROOM);
  expect(placement.possible, `responsive viewport did not have wheel headroom: ${JSON.stringify(placement)}`).toBe(true);
  const state = await waitForResponsiveViewport(page);
  expect(state.scrollY, `responsive viewport lacked upward wheel headroom: ${JSON.stringify(state)}`)
    .toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_HEADROOM);
  expect(state.maxScrollY - state.scrollY, `responsive viewport lacked downward wheel headroom: ${JSON.stringify(state)}`)
    .toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_HEADROOM);
  return state;
}

async function waitForResponsiveWheel(page, eventIndex, direction) {
  await expect.poll(() => page.evaluate(({ start, deltaDirection }) =>
    window.__c09ResponsiveWheel.events.slice(start).some(event => Math.sign(event.deltaY) === deltaDirection),
  { start: eventIndex, deltaDirection: direction })).toBe(true);
  const event = await page.evaluate(({ start, deltaDirection }) =>
    window.__c09ResponsiveWheel.events.slice(start).find(item => Math.sign(item.deltaY) === deltaDirection),
  { start: eventIndex, deltaDirection: direction });
  expect(event.deltaY).toBe(direction * RESPONSIVE_WHEEL_DELTA);
  return event;
}

function saveEnvironment(names) {
  return Object.fromEntries(names.map(name => [name, process.env[name]]));
}

function restoreEnvironment(previous) {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function destinationRegistry(root) {
  const stat = fs.lstatSync(root);
  return JSON.stringify({
    version: 1,
    destinations: [{
      id: 'synthetic-c09-archive',
      label: 'Synthetic reserve',
      kind: 'local',
      root,
      expectedRoot: { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 448 },
      mount: null
    }]
  });
}

async function submitKeyAction(page, label, { acknowledge = false } = {}) {
  await page.locator('#backup-key-actions').getByRole('button', { name: label, exact: true }).click();
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  if (acknowledge) await page.locator('#backup-key-ack-check').check();
  await page.locator('#backup-key-password').fill(owner.password);
  const operation = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/backup/keys/operations');
  await page.locator('#backup-key-confirm-submit').click();
  const result = await operation;
  expect(result.ok()).toBe(true);
  await expect(page.locator('#backup-key-confirmation')).toBeHidden();
}

async function publishAndActivateManagedKey(page, custodyDirectory) {
  await expect(page.locator('#backup-key-status')).toContainText('not initialized');
  await submitKeyAction(page, 'Initialize protected key storage');
  await expect(page.locator('#backup-key-status')).toContainText('no active managed key');
  await submitKeyAction(page, 'Create recovery key');
  await expect(page.locator('#backup-key-actions')).toContainText('Publish recovery file');
  await submitKeyAction(page, 'Publish recovery file');

  const downloadWait = page.waitForEvent('download');
  await page.locator('#backup-key-actions').getByRole('button', { name: 'Download recovery file', exact: true }).click();
  await expect(page.locator('#backup-key-confirmation')).toBeVisible();
  await page.locator('#backup-key-password').fill(owner.password);
  await page.locator('#backup-key-confirm-submit').click();
  const download = await downloadWait;
  expect(download.suggestedFilename()).toBe('backup-recovery-key.json');
  const custodyPath = path.join(custodyDirectory, 'synthetic-c09-recovery.json');
  await download.saveAs(custodyPath);
  fs.chmodSync(custodyPath, 0o600);
  await expect(page.locator('#backup-key-confirmation')).toBeHidden();

  await submitKeyAction(page, 'Acknowledge this recovery file', { acknowledge: true });
  await expect(page.locator('#backup-key-actions')).toContainText('Activate recovery key');
  await submitKeyAction(page, 'Activate recovery key');
  await expect(page.locator('#backup-key-inventory')).toContainText('Generation 1 · Active');
  await expect(page.locator('[name="backup-encryption-mode"][value="managed-key"]')).toBeEnabled();
  return custodyPath;
}

async function compareResponsiveOwnerPanel(page, expectedSource) {
  const panel = page.locator('#backup-destinations');
  const sourceDetails = page.locator('#backup-destination-source-details');
  const widths = [[1280, 900], [768, 900], [390, 844], [320, 760]];
  await page.evaluate(() => {
    const observation = { events: [] };
    window.addEventListener('wheel', event => observation.events.push({
      deltaY: event.deltaY, clientX: event.clientX, clientY: event.clientY
    }),
      { capture: true, passive: true });
    window.__c09ResponsiveWheel = observation;
  });
  const observations = [];
  for (const [width, height] of widths) {
    await page.setViewportSize({ width, height });
    await placePanelWithWheelHeadroom(page, panel);
    await page.mouse.move(Math.floor(width / 2), Math.floor(height / 2));
    const scrollBefore = await waitForResponsiveViewport(page);
    const downEventIndex = await page.evaluate(() => window.__c09ResponsiveWheel.events.length);
    await page.mouse.wheel(0, RESPONSIVE_WHEEL_DELTA);
    const downWheel = await waitForResponsiveWheel(page, downEventIndex, 1);
    expect(downWheel.clientX).toBeGreaterThanOrEqual(0);
    expect(downWheel.clientX).toBeLessThan(width);
    expect(downWheel.clientY).toBeGreaterThanOrEqual(0);
    expect(downWheel.clientY).toBeLessThan(height);
    await expect.poll(async () => Math.round(await page.evaluate(() => window.scrollY) - scrollBefore.scrollY))
      .toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_DELTA - RESPONSIVE_WHEEL_TOLERANCE);
    const afterDown = await waitForResponsiveViewport(page);
    const downMovement = afterDown.scrollY - scrollBefore.scrollY;
    expect(downMovement).toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_DELTA - RESPONSIVE_WHEEL_TOLERANCE);
    expect(downMovement).toBeLessThanOrEqual(RESPONSIVE_WHEEL_DELTA + RESPONSIVE_WHEEL_TOLERANCE);

    const upEventIndex = await page.evaluate(() => window.__c09ResponsiveWheel.events.length);
    await page.mouse.wheel(0, -RESPONSIVE_WHEEL_DELTA);
    const upWheel = await waitForResponsiveWheel(page, upEventIndex, -1);
    expect(upWheel.clientX).toBeGreaterThanOrEqual(0);
    expect(upWheel.clientX).toBeLessThan(width);
    expect(upWheel.clientY).toBeGreaterThanOrEqual(0);
    expect(upWheel.clientY).toBeLessThan(height);
    await expect.poll(async () => Math.round(afterDown.scrollY - await page.evaluate(() => window.scrollY)))
      .toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_DELTA - RESPONSIVE_WHEEL_TOLERANCE);
    const afterUp = await waitForResponsiveViewport(page);
    const upMovement = afterDown.scrollY - afterUp.scrollY;
    expect(upMovement).toBeGreaterThanOrEqual(RESPONSIVE_WHEEL_DELTA - RESPONSIVE_WHEEL_TOLERANCE);
    expect(upMovement).toBeLessThanOrEqual(RESPONSIVE_WHEEL_DELTA + RESPONSIVE_WHEEL_TOLERANCE);
    expect(Math.abs(afterUp.scrollY - scrollBefore.scrollY)).toBeLessThanOrEqual(RESPONSIVE_WHEEL_TOLERANCE);
    await panel.scrollIntoViewIfNeeded();
    await expect(page.locator('#backup-destination-source-status')).toContainText('Ready to copy');
    await expect(page.locator('#backup-destination-caution')).toBeVisible();
    expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(sourceDetails).toBeVisible();
    const sourceSummary = sourceDetails.locator('summary');
    await sourceSummary.focus();
    await expect(sourceSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => sourceDetails.evaluate(node => node.open)).toBe(true);
    const keyboardDisclosureOpened = await sourceDetails.evaluate(node => node.open);
    await expect(sourceDetails).toContainText(expectedSource.sha256);
    await expect(sourceDetails).toContainText(`${expectedSource.bytes.toLocaleString()} bytes`);
    await page.keyboard.press('Enter');
    await expect.poll(() => sourceDetails.evaluate(node => node.open)).toBe(false);

    const acknowledgement = page.locator('#backup-destination-risk-ack');
    const copy = page.locator('#backup-destination-copy');
    await expect(acknowledgement).toBeEnabled();
    if (!await acknowledgement.isChecked()) await acknowledgement.check();
    else await acknowledgement.focus();
    await expect(acknowledgement).toBeChecked();
    await expect(copy).toBeEnabled();
    await page.keyboard.press('Tab');
    await expect(copy).toBeFocused();
    const keyboardCopyFocused = await copy.evaluate(node => document.activeElement === node);
    const bounds = await copy.boundingBox();
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
    observations.push({
      width, height, baselineY: scrollBefore.scrollY, afterDownY: afterDown.scrollY, afterUpY: afterUp.scrollY,
      downWheelDelta: downWheel.deltaY, downMovement, upWheelDelta: upWheel.deltaY, upMovement,
      netDrift: afterUp.scrollY - scrollBefore.scrollY,
      upHeadroom: scrollBefore.scrollY, downHeadroom: scrollBefore.maxScrollY - scrollBefore.scrollY,
      keyboardDisclosureOpened,
      keyboardAcknowledged: await acknowledgement.isChecked(), keyboardCopyFocused
    });
  }
  return observations;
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

  if (cleanup.runPassed && testInfo.status === testInfo.expectedStatus && !contextCloseError && !fixtureStopError) {
    if (!cleanup.fixtureStopOutcome || cleanup.fixtureStopOutcome.lifecycleStatus !== 'drained'
        || cleanup.fixtureStopOutcome.rootRemoved !== true || cleanup.fixtureStopOutcome.rootPreserved !== false) {
      throw new Error('EX04_C09_DESTINATION_CLEANUP_UNCERTAIN');
    }
    validateBackupOwnerExternalRoot(cleanup.temporary, 'smoke-c07-owner-');
    validateBackupOwnerExternalRoot(cleanup.supportRoot, 'smoke-c07-owner-');
    fs.rmSync(cleanup.temporary, { recursive: true, force: false });
    fs.rmSync(cleanup.supportRoot, { recursive: true, force: false });
    return;
  }
  if (cleanup.runPassed && testInfo.status === testInfo.expectedStatus) {
    throw contextCloseError || fixtureStopError || new Error('EX04_C09_DESTINATION_CLEANUP_UNCERTAIN');
  }
});

test('real Owner prepares one managed archive and verifies one registered destination copy', async ({ browser }) => {
  const previousTmpdir = process.env.TMPDIR;
  let temporary;
  let supportRoot;
  try {
    // Allocate separate mode-0700 destination/support roots under a trusted temp parent.
    // Restore the caller's private TMPDIR before creating the source fixture below.
    process.env.TMPDIR = '/tmp';
    temporary = createBackupOwnerExternalRoot('smoke-c07-owner-');
    supportRoot = createBackupOwnerExternalRoot('smoke-c07-owner-');
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }
  const destinationRoot = temporary;
  const keyDeliveryRoot = path.join(supportRoot, 'key-delivery');
  const custodyDirectory = path.join(supportRoot, 'custody');
  const exportStagingDirectory = path.join(supportRoot, 'export-staging');
  const restoreStagingDirectory = path.join(supportRoot, 'restore-staging');
  fs.mkdirSync(custodyDirectory, { mode: 0o700 });
  fs.mkdirSync(exportStagingDirectory, { mode: 0o700 });
  fs.mkdirSync(restoreStagingDirectory, { mode: 0o700 });
  const envNames = [
    'BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID', 'BACKUP_KEY_RECOVERY_DELIVERY_DIR',
    'BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON',
    'BACKUP_EXPORT_STAGING_DIR', 'BACKUP_RESTORE_STAGING_DIR'
  ];
  const previousEnvironment = saveEnvironment(envNames);
  Object.assign(process.env, {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: modelId,
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: keyDeliveryRoot,
    BACKUP_DESTINATIONS_ENABLED: '1',
    BACKUP_DESTINATIONS_JSON: destinationRegistry(destinationRoot),
    BACKUP_EXPORT_STAGING_DIR: exportStagingDirectory,
    BACKUP_RESTORE_STAGING_DIR: restoreStagingDirectory
  });
  let fixture;
  let context;
  let page;
  let sourceObservation = null;
  let recoveryFile = null;
  const downloadEvents = [];
  const exportRequests = [];
  const deliveryRequests = [];
  const destinationPreviews = [];
  const destinationCatalogEvidence = [];
  const browserErrors = [];
  const cleanup = { temporary, supportRoot, previousEnvironment, fixture: null, context: null, runPassed: false };
  pendingCleanup = cleanup;

  try {
    fixture = await startWeightFixture({ sensorMap: true, externalSourceRoot: true, experimentalFeatures: true });
    cleanup.fixture = fixture;
    context = await browser.newContext({ baseURL: fixture.baseURL, acceptDownloads: true });
    cleanup.context = context;
    await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') browserErrors.push(message.text()); });
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('download', download => downloadEvents.push(download.suggestedFilename()));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/backup/export/jobs' && request.method() === 'POST') exportRequests.push(request.postDataJSON());
      if (url.pathname === '/api/backup/deliveries' && request.method() === 'POST') deliveryRequests.push(request.postDataJSON());
    });
    page.on('response', async response => {
      const url = new URL(response.url());
      if (url.pathname !== '/api/backup/destinations') return;
      const body = await response.json().catch(() => ({}));
      const evidence = { status: response.status(), state: body.state, enabled: body.enabled,
        hasRevision: typeof body.config_revision === 'string', destinations: (body.destinations || []).map(item => ({
          id: item.id, state: item.state, code: item.code, risk_condition: item.risk_condition
        })), attemptCount: body.attempts?.length || 0 };
      destinationCatalogEvidence.push(evidence);
      if (url.searchParams.has('source_job_id')) destinationPreviews.push({ url: url.pathname + url.search, body });
    });

    const notesDir = path.join(fixture.fixtureRoot, 'notes');
    const observationsPath = path.join(notesDir, 'weight-habitat', 'observations', '2026-01-01-observations.jsonl');
    fs.writeFileSync(observationsPath, OBSERVATION_ROW, { mode: 0o600 });
    sourceObservation = fs.readFileSync(observationsPath);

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
    await publishAndActivateManagedKey(page, custodyDirectory).then(value => { recoveryFile = value; });
    await page.locator('[name="backup-encryption-mode"][value="managed-key"]').check();
    await expect(page.locator('#backup-encryption-summary')).toContainText('Selected: encrypted ZIP');

    const prepareResponsePromise = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/backup/export/jobs');
    const downloadsBeforePreparation = downloadEvents.length;
    await page.locator('#btn-prepare-backup-destination').click();
    const prepareResponse = await prepareResponsePromise;
    const prepareBody = await prepareResponse.json().catch(() => ({}));
    expect(prepareResponse.ok(), 'one new selective export must be accepted').toBe(true);
    await expect(page.locator('#backup-destination-source-status')).toContainText('Ready to copy');
    await expect(page.locator('#backup-destination-source-status')).toContainText('Managed ciphertext');
    await expect(page.locator('#backup-destination-copy')).toContainText('(encrypted)');
    expect(downloadEvents).toHaveLength(downloadsBeforePreparation);
    expect(exportRequests).toHaveLength(1);
    expect(exportRequests[0].format_version).toBe(2);
    expect(exportRequests[0].encryption?.mode).toBe('managed-key');
    const sourceJobId = prepareBody.job_id;
    expect(sourceJobId).toMatch(/^[0-9a-f-]{36}$/);

    // Establish the expected managed ciphertext independently before asking the destination to copy it.
    const settledJobResponse = await context.request.get(`${fixture.baseURL}/api/backup/export/jobs/${encodeURIComponent(sourceJobId)}`);
    expect(settledJobResponse.ok()).toBe(true);
    const settledSourceDto = await settledJobResponse.json();
    const sourceDownload = await context.request.get(`${fixture.baseURL}/api/backup/export/jobs/${encodeURIComponent(sourceJobId)}/download`);
    expect(sourceDownload.ok()).toBe(true);
    const sourceBytes = await sourceDownload.body();
    const expectedSourceSha = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const expectedSourceBytes = sourceBytes.length;
    expect(settledSourceDto).toMatchObject({ job_id: sourceJobId, status: 'ready', phase: 'ready',
      sha256: expectedSourceSha, bytes: { archive: expectedSourceBytes } });
    expect(downloadEvents).toHaveLength(downloadsBeforePreparation);

    const sourceHash = page.locator('#backup-destination-source-hash');
    const sourceDetails = page.locator('#backup-destination-source-details');
    await sourceDetails.locator('summary').click();
    await expect(sourceDetails).toHaveJSProperty('open', true);
    const preparedSha = await sourceHash.textContent();
    expect(preparedSha).toMatch(/^[a-f0-9]{64}$/);
    expect(preparedSha).toBe(expectedSourceSha);
    const preparedSizeText = await page.locator('#backup-destination-source-bytes').textContent();
    expect(preparedSizeText).toMatch(/^[\d,]+ bytes/);
    expect(Number(preparedSizeText.match(/^[\d,]+/)[0].replaceAll(',', ''))).toBe(expectedSourceBytes);
    await sourceDetails.locator('summary').click();
    await expect.poll(() => sourceDetails.evaluate(node => node.open)).toBe(false);
    const preparedProgressText = await page.locator('#backup-export-progress').textContent();
    expect(preparedProgressText).toContain('No browser download was started');
    expect(preparedProgressText.toLowerCase()).not.toContain('unencrypted');
    expect(preparedProgressText).toMatch(/recovery file/i);

    await expect(page.locator('#backup-destinations-refresh')).toBeEnabled();
    const destinationSelect = page.locator('#backup-destination-select');
    const destinationReadiness = { status: await page.locator('#backup-destination-status').textContent(), source: await page.locator('#backup-destination-source-status').textContent(), catalog: destinationCatalogEvidence };
    await expect(destinationSelect, JSON.stringify(destinationReadiness)).toBeEnabled();
    await destinationSelect.selectOption('synthetic-c09-archive');
    await expect(page.locator('#backup-destination-risk')).not.toContainText('Choose one available');
    expect(deliveryRequests).toHaveLength(0);
    await expect.poll(() => destinationPreviews.length).toBeGreaterThan(0);
    const preview = destinationPreviews.at(-1);
    expect(preview.url).toBe(`/api/backup/destinations?source_job_id=${sourceJobId}&sha256=${expectedSourceSha}&bytes=${expectedSourceBytes}`);
    expect(JSON.stringify(preview.body)).not.toContain(temporary);
    expect(destinationCatalogEvidence.at(-1)).toMatchObject({ status: 200, state: 'available', enabled: true,
      hasRevision: true, destinations: [{ id: 'synthetic-c09-archive', state: 'available' }] });

    const responsiveObservations = await compareResponsiveOwnerPanel(page,
      { sha256: expectedSourceSha, bytes: expectedSourceBytes });
    console.info(`C09 responsive Owner wheel/keyboard observations: ${JSON.stringify(responsiveObservations)}`);
    await expect(page.locator('#backup-destination-copy')).toBeEnabled();
    const copyResponsePromise = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/backup/deliveries');
    await page.locator('#backup-destination-copy').click();
    const copyResponse = await copyResponsePromise;
    const attemptDto = await copyResponse.json().catch(() => ({}));
    expect(copyResponse.ok(), `delivery request returned ${copyResponse.status()}`).toBe(true);
    await expect(page.locator('#backup-destination-attempt-status')).toContainText('Verified', { timeout: 15000 });
    expect(deliveryRequests).toHaveLength(1);
    const delivery = deliveryRequests[0];
    expect(Object.keys(delivery).sort()).toEqual([
      'bytes', 'config_revision', 'destination_id', 'idempotency_key', 'risk_acknowledgement', 'sha256', 'source_job_id'
    ]);
    expect(delivery).toMatchObject({
      destination_id: 'synthetic-c09-archive',
      source_job_id: sourceJobId,
      sha256: expectedSourceSha,
      bytes: expectedSourceBytes,
      idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
      risk_acknowledgement: { accepted: true, condition: preview.body.destinations[0].risk_condition }
    });
    expect(delivery.config_revision).toBe(preview.body.config_revision);
    expect(deliveryRequests.some(request => JSON.stringify(request).includes(temporary))).toBe(false);
    expect(exportRequests).toHaveLength(1);
    expect(downloadEvents).toHaveLength(downloadsBeforePreparation);
    const finalAttemptResponse = await context.request.get(`${fixture.baseURL}/api/backup/deliveries/${encodeURIComponent(attemptDto.attempt_id)}`);
    expect(finalAttemptResponse.ok()).toBe(true);
    const finalAttempt = await finalAttemptResponse.json();
    expect(finalAttempt.status).toBe('verified');
    expect(finalAttempt.receipt).toMatchObject({ attempt_id: attemptDto.attempt_id,
      sha256: expectedSourceSha, bytes: expectedSourceBytes });
    expect(finalAttempt.risk).toEqual({ condition: delivery.risk_acknowledgement.condition, independence: 'unverified', acknowledged: true });
    const attemptInspection = page.locator('#backup-destination-attempt-inspection');
    const attemptSummary = attemptInspection.locator('summary');
    await attemptSummary.focus();
    await expect(attemptSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => attemptInspection.evaluate(node => node.open)).toBe(true);
    expect(await page.locator('#backup-destination-attempt-receipt').textContent()).toContain('independence remains unverified');
    expect(await page.locator('#backup-destinations').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator('body').textContent()).not.toContain(temporary);
    expect(await page.locator('body').textContent()).not.toContain(owner.password);

    const destinationFiles = fs.readdirSync(destinationRoot, { withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => ({ name: entry.name, bytes: fs.readFileSync(path.join(destinationRoot, entry.name)) }));
    const archiveCopies = destinationFiles.filter(file => crypto.createHash('sha256').update(file.bytes).digest('hex') === expectedSourceSha);
    expect(archiveCopies).toHaveLength(1);
    expect(archiveCopies[0].bytes).toEqual(sourceBytes);
    const receipt = destinationFiles.map(file => {
      try { return JSON.parse(file.bytes.toString('utf8')); }
      catch { return null; }
    }).find(item => item?.version === 1 && item.attempt_id === attemptDto.attempt_id);
    expect(receipt).toMatchObject({ version: 1, attempt_id: attemptDto.attempt_id,
      source: { job_id: sourceJobId, sha256: expectedSourceSha, bytes: expectedSourceBytes, archive_version: 2, kind: 'managed' },
      verification: { outcome: 'verified', verified_at: expect.any(String) } });
    const custodyBytes = fs.readFileSync(recoveryFile);
    expect(destinationFiles.some(file => file.bytes.equals(custodyBytes))).toBe(false);
    expect(fs.readFileSync(observationsPath)).toEqual(sourceObservation);
    expect(browserErrors).toEqual([]);
    cleanup.runPassed = true;
  } catch (error) {
    throw error;
  }
});

test('MS-02, MS-12, MS-59: refuses competing backup attachment, invalidates stale prepared copy, and reports honest encryption receipts', async ({ browser }) => {
  const previousTmpdir = process.env.TMPDIR;
  let temporary;
  let supportRoot;
  try {
    process.env.TMPDIR = '/tmp';
    temporary = createBackupOwnerExternalRoot('smoke-c07-owner-');
    supportRoot = createBackupOwnerExternalRoot('smoke-c07-owner-');
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }
  const destinationRoot = temporary;
  const keyDeliveryRoot = path.join(supportRoot, 'key-delivery');
  const custodyDirectory = path.join(supportRoot, 'custody');
  const exportStagingDirectory = path.join(supportRoot, 'export-staging');
  const restoreStagingDirectory = path.join(supportRoot, 'restore-staging');
  fs.mkdirSync(custodyDirectory, { mode: 0o700 });
  fs.mkdirSync(exportStagingDirectory, { mode: 0o700 });
  fs.mkdirSync(restoreStagingDirectory, { mode: 0o700 });
  const envNames = [
    'BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID', 'BACKUP_KEY_RECOVERY_DELIVERY_DIR',
    'BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON',
    'BACKUP_EXPORT_STAGING_DIR', 'BACKUP_RESTORE_STAGING_DIR'
  ];
  const previousEnvironment = saveEnvironment(envNames);
  Object.assign(process.env, {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: modelId,
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: keyDeliveryRoot,
    BACKUP_DESTINATIONS_ENABLED: '1',
    BACKUP_DESTINATIONS_JSON: destinationRegistry(destinationRoot),
    BACKUP_EXPORT_STAGING_DIR: exportStagingDirectory,
    BACKUP_RESTORE_STAGING_DIR: restoreStagingDirectory
  });
  const browserErrors = [];
  const downloadEvents = [];
  const deliveryPosts = [];
  const cleanup = { temporary, supportRoot, previousEnvironment, fixture: null, context: null, runPassed: false };
  pendingCleanup = cleanup;

  try {
    const fixture = await startWeightFixture({ sensorMap: true, externalSourceRoot: true, experimentalFeatures: true });
    cleanup.fixture = fixture;

    // Seed a second isolated synthetic enclosure (west-habitat) alongside weight-habitat
    const notesDir = path.join(fixture.fixtureRoot, 'notes');
    const registryPath = path.join(notesDir, 'terrariums.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.terrariums.push({
      id: 'west-habitat',
      name: 'West Habitat',
      theme: 'savannah',
      role: 'animal',
      has_camera: false,
      has_sensors: false
    });
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    fs.mkdirSync(path.join(notesDir, 'west-habitat'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(notesDir, 'west-habitat', 'config.json'), JSON.stringify({ temperatureUnit: 'c', sentinel: 'west' }));
    fs.writeFileSync(path.join(notesDir, 'weight-habitat', 'observations', '2026-01-01-observations.jsonl'), OBSERVATION_ROW, { mode: 0o600 });

    const context = await browser.newContext({ baseURL: fixture.baseURL, acceptDownloads: true });
    cleanup.context = context;
    await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    const page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') browserErrors.push(message.text()); });
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('download', download => downloadEvents.push(download.suggestedFilename()));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/backup/deliveries' && request.method() === 'POST') deliveryPosts.push(request.postDataJSON());
    });

    await page.goto('/login', { waitUntil: 'domcontentloaded' });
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
    await publishAndActivateManagedKey(page, custodyDirectory);

    // Select ONLY weight-habitat (uncheck west-habitat)
    await expect(page.locator('[data-backup-terrarium="west-habitat"]')).toBeChecked();
    await page.locator('[data-backup-terrarium="west-habitat"]').uncheck();
    await expect(page.locator('[data-backup-terrarium="weight-habitat"]')).toBeChecked();

    // MS-59: prepare weight-habitat plain archive, acknowledge destination, then change scope -> invalidated
    await page.locator('#btn-prepare-backup-destination').click();
    await expect(page.locator('#backup-destination-source-status')).toContainText('Ready to copy');
    await expect(page.locator('#backup-export-progress')).toContainText('Source ready');
    await expect(page.locator('#backup-export-progress')).toHaveRole('status');
    await expect(page.locator('#backup-destination-source-status')).not.toHaveRole('status');
    await expect(page.locator('.toast.success').filter({ hasText: 'ready to copy' })).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#backup-destination-copy')).toContainText('(plain)');
    await expect(page.locator('#backup-destination-select')).toBeEnabled();
    await page.locator('#backup-destination-select').selectOption('synthetic-c09-archive');
    await page.locator('#backup-destination-risk-ack').check();
    await expect(page.locator('#backup-destination-copy')).toBeEnabled();

    await page.locator('[data-backup-terrarium="west-habitat"]').check();
    await expect(page.locator('#backup-destination-risk-ack')).not.toBeChecked();
    await expect(page.locator('#backup-destination-copy')).toBeDisabled();
    await expect(page.locator('#backup-destination-status')).toContainText('Backup selection changed');
    expect(deliveryPosts).toHaveLength(0);

    // Re-select weight-habitat only for MS-02 competing backup test
    await page.locator('[data-backup-terrarium="west-habitat"]').uncheck();

    // Create a real competing west-habitat core-only job on the server
    const competingStart = await context.request.post(`${fixture.baseURL}/api/backup/export/jobs`, {
      data: { format_version: 2, terrariums: ['west-habitat'], categories: ['core'] }
    });
    expect(competingStart.status()).toBe(202);
    const competingJobId = (await competingStart.json()).job_id;
    await expect.poll(async () => {
      const r = await context.request.get(`${fixture.baseURL}/api/backup/export/jobs/${encodeURIComponent(competingJobId)}`);
      return (await r.json()).status;
    }).toBe('ready');

    // Return 409 BACKUP_EXPORT_JOB_ACTIVE referencing the real west-habitat job on the browser's next POST
    const downloadsBeforeConflict = downloadEvents.length;
    await page.route('**/api/backup/export/jobs', route => route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'BACKUP_EXPORT_JOB_ACTIVE',
        error: 'Another backup is running. Try again when it finishes.',
        active_job_id: competingJobId
      })
    }), { times: 1 });
    await page.locator('#btn-download-backup').click();
    await expect(page.locator('#backup-export-progress')).toContainText('Another backup is running. Try again when it finishes.');
    expect(downloadEvents).toHaveLength(downloadsBeforeConflict);
    await expect(page.locator('[data-backup-terrarium="weight-habitat"]')).toBeChecked();
    await expect(page.locator('[data-backup-terrarium="west-habitat"]')).not.toBeChecked();

    // Now download weight-habitat plain ZIP cleanly and inspect manifest + honest plain receipt
    const [plainDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#btn-download-backup').click()
    ]);
    const plainZip = fs.readFileSync(await plainDownload.path());
    const plainManifest = JSON.parse((await readZipEntryBuffer(plainZip, 'backup-manifest.json')).toString('utf8'));
    expect(plainManifest.archive_scope).toBe('selective');
    expect(plainManifest.selection.terrariums).toEqual(['weight-habitat']);
    const plainEntries = (await listZipEntries(plainZip)).map(entry => entry.name);
    expect(plainEntries.some(name => name.startsWith('notes/west-habitat/'))).toBe(false);
    const plainProgress = await page.locator('#backup-export-progress').textContent();
    expect(plainProgress).toContain('Download started');
    expect(plainProgress).toContain('unencrypted');

    // MS-12: switch to managed encryption, download, and verify receipt never claims unencrypted
    await page.locator('[name="backup-encryption-mode"][value="managed-key"]').check();
    const [managedDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#btn-download-backup').click()
    ]);
    await managedDownload.path();
    const managedProgress = await page.locator('#backup-export-progress').textContent();
    expect(managedProgress).toContain('Download started');
    expect(managedProgress.toLowerCase()).not.toContain('unencrypted');
    expect(managedProgress).toMatch(/recovery file/i);

    expect(browserErrors.filter(msg => !/^Failed to load resource: the server responded with a status of 409\b/.test(msg))).toEqual([]);
    cleanup.runPassed = true;
  } catch (error) {
    throw error;
  }
});
