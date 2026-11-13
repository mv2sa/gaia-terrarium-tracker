'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseBackupKeyOwnerConfig } = require('../lib/backup-key-owner-config');
const { createBackupOwnerExternalRoot, validateBackupOwnerExternalRoot } = require('./helpers/backup-owner-external-root');
const { startWeightFixture } = require('./smoke/ex04-fixture');

const MODEL_ID = '90000000-0000-4000-8000-000000000001';
const SOURCE_ROOT = fs.realpathSync(path.resolve(__dirname, '..'));

function parseOwnerConfig(notesDir, deliveryRoot, dataRoots = [SOURCE_ROOT, notesDir]) {
  return parseBackupKeyOwnerConfig({
    env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: MODEL_ID,
      BACKUP_KEY_RECOVERY_DELIVERY_DIR: deliveryRoot },
    notesDir,
    dataRoots
  });
}

function expectExternalPrivateRoot(root, prefix) {
  expect(validateBackupOwnerExternalRoot(root, prefix)).toBe(root);
  const stat = fs.lstatSync(root);
  expect(stat.uid).toBe(process.getuid());
  expect(stat.mode & 0o777).toBe(0o700);
  expect(fs.realpathSync(root)).toBe(root);
  expect(path.relative(SOURCE_ROOT, root).startsWith('..')).toBe(true);
}

function expectPrivateCheckoutTmpdir(root) {
  const stat = fs.lstatSync(root);
  expect(path.basename(root)).toMatch(/^\.backup-owner-source-tmp-/);
  expect(stat.isDirectory()).toBe(true);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(stat.uid).toBe(process.getuid());
  expect(stat.mode & 0o777).toBe(0o700);
  expect(fs.realpathSync(root)).toBe(root);
  expect(path.relative(SOURCE_ROOT, root).startsWith('tests/')).toBe(true);
}

function expectDisjointRoots(first, second) {
  expect(path.relative(first, second).startsWith('..')).toBe(true);
  expect(path.relative(second, first).startsWith('..')).toBe(true);
}

test('external owner roots bypass an in-checkout TMPDIR and preserve source-root config guards', async () => {
  const previousTmpdir = process.env.TMPDIR;
  const checkoutTmpdir = fs.mkdtempSync(path.join(SOURCE_ROOT, 'tests/.backup-owner-source-tmp-'));
  let deliveryRoot;
  let fixture;
  let fixtureStopOutcome;
  let cleanupAuthorized = false;

  try {
    expectPrivateCheckoutTmpdir(checkoutTmpdir);
    process.env.TMPDIR = checkoutTmpdir;
    deliveryRoot = createBackupOwnerExternalRoot('smoke-c07-owner-');
    expectExternalPrivateRoot(deliveryRoot, 'smoke-c07-owner-');

    const notesInsideCheckout = path.join(SOURCE_ROOT, 'tests/.owner-notes-inside');
    const deliveryInsideCheckout = path.join(SOURCE_ROOT, 'tests/.owner-delivery-inside');
    expect(parseOwnerConfig(notesInsideCheckout, deliveryInsideCheckout).state).toBe('not-configured');
    expect(parseOwnerConfig(notesInsideCheckout, deliveryRoot).state).toBe('not-configured');

    fixture = await startWeightFixture({ externalSourceRoot: true });
    const fixtureRoot = fixture.fixtureRoot;
    const notesOutsideCheckout = path.join(fixtureRoot, 'notes');
    expectExternalPrivateRoot(fixtureRoot, 'ex04-browser-');
    expectDisjointRoots(deliveryRoot, fixtureRoot);
    expectDisjointRoots(deliveryRoot, notesOutsideCheckout);
    expect(path.resolve(notesOutsideCheckout)).not.toBe(SOURCE_ROOT);
    expect(path.relative(SOURCE_ROOT, notesOutsideCheckout).startsWith('..')).toBe(true);
    expect(parseOwnerConfig(notesOutsideCheckout, deliveryInsideCheckout).state).toBe('not-configured');

    const config = parseOwnerConfig(notesOutsideCheckout, deliveryRoot);
    expect(config).toMatchObject({ enabled: true, configured: true, state: 'not-initialized', notesDir: notesOutsideCheckout,
      protectedRoot: path.join(notesOutsideCheckout, 'auth', 'backup-keys'),
      lifecycleRoot: path.join(notesOutsideCheckout, 'auth', 'backup-lifecycle'), deliveryRoot });
    expect(config.dataRoots).toEqual([SOURCE_ROOT, notesOutsideCheckout]);
    expect(fs.readdirSync(deliveryRoot)).toHaveLength(0);

    fixtureStopOutcome = await fixture.stop();
    expect(fixtureStopOutcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: true,
      rootPreserved: false, failureCode: null });
    expect(fs.existsSync(fixtureRoot)).toBe(false);
    cleanupAuthorized = true;
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (fixture && !fixtureStopOutcome) {
      try { await fixture.stop({ preserveRoot: true }); } catch { /* Failed fixtures retain their verified child root. */ }
    }
    if (cleanupAuthorized && deliveryRoot) {
      validateBackupOwnerExternalRoot(deliveryRoot, 'smoke-c07-owner-');
      fs.rmdirSync(deliveryRoot);
    }
    if (cleanupAuthorized) fs.rmSync(checkoutTmpdir, { recursive: true, force: false });
  }
});

test('external source-root selection accepts only a boolean flag', async () => {
  await expect(startWeightFixture({ externalSourceRoot: '1' })).rejects.toMatchObject({ code: 'EX04_EXTERNAL_SOURCE_ROOT_INVALID' });
});
