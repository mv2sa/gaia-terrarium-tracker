'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PIN, PREVIOUS_PIN, checkEntry, readChecked } = require('../ae02/profile');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');

const PIN_UPGRADE_JOURNAL_NAME = '.migrate-pin.json';
const PIN_INSPECT_NAME = '.migrate-pin-config.inspect';
const pathExists = name => {
  try { fs.lstatSync(name); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

function credential(file, expected, pattern, error) {
  try {
    const value = file === expected ? readChecked(file, 256) : '';
    if (!pattern.test(value)) throw new Error();
    return value.trim();
  } catch (_) { throw new Error(error); }
}

function readPinJournal(journalPath) {
  try {
    const raw = JSON.parse(readChecked(journalPath, 1024));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).sort().join(',') !== 'fromSha256,toSha256,version' ||
        raw.version !== 1 || raw.fromSha256 !== PREVIOUS_PIN || raw.toSha256 !== PIN) throw new Error();
    return raw;
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE'); }
}

function validateExisting(ctx, deps, ready, { skipConfigContent = false } = {}) {
  const { raw, dir, store, resolveCommonDir, verifyBinary } = ctx;
  const next = { ...raw, sha256: PIN };
  deps.validateProfileSchema(next);
  const password = credential(raw.passwordFile, path.join(dir, 'builtin-auth.password'),
    /^[A-Za-z0-9_-]{24,72}\n?$/, 'GAIA_QUEUE_PROFILE_PASSWORD');
  credential(raw.tokenSecretFile, path.join(dir, 'builtin-auth.token-secret'),
    /^[A-Za-z0-9_-]{32,128}\n?$/, 'GAIA_QUEUE_PROFILE_TOKEN_SECRET');
  deps.checkoutIdentity(raw, store, resolveCommonDir, [], { requireBuiltin: ready });
  for (const subdir of deps.SUBDIRS) checkEntry(path.join(dir, subdir), true);
  deps.checkDags(dir, []);
  deps.checkUsers(dir, raw, password, []);
  const expected = deps.templates(dir, next);
  const inspectPath = path.join(dir, PIN_INSPECT_NAME);
  const configFile = !pathExists(ctx.configPath) && skipConfigContent && pathExists(inspectPath) ? inspectPath : ctx.configPath;
  checkEntry(configFile, false);
  const configOk = skipConfigContent || readChecked(configFile, 16384) === expected.config;
  if (!configOk || readChecked(path.join(dir, 'base.yaml'), 4096) !== expected.base ||
      readChecked(path.join(dir, 'dags/ci-all.yaml'), 16384) !== expected.workflow) {
    throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  }
  verifyBinary(raw.binary);
  return expected;
}

function verifyInhibitedConfig(dir, configPath, expectedConfig) {
  const inspectPath = path.join(dir, PIN_INSPECT_NAME);
  if (pathExists(configPath)) {
    if (pathExists(inspectPath)) fs.unlinkSync(inspectPath);
    fs.renameSync(configPath, inspectPath);
    fsyncDirectory(fs, dir);
  }
  checkEntry(inspectPath, false);
  fs.chmodSync(inspectPath, 0o600);
  let matched = false;
  try { matched = readChecked(inspectPath, 16384) === expectedConfig; } catch (_) { matched = false; }
  if (!matched) {
    fs.chmodSync(inspectPath, 0o000);
    throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  }
  return inspectPath;
}

function commitPinUpgrade(ctx, deps, { current, journalPath, resuming }) {
  const { store, dir, configPath, profilePath, verifyBinary, resolveCommonDir, scanProcesses } = ctx;
  const inspectPath = path.join(dir, PIN_INSPECT_NAME);
  const configInhibited = !pathExists(configPath) || (fs.lstatSync(configPath).mode & 0o777) === 0o000;
  const expected = validateExisting({ ...ctx, raw: current }, deps, true, { skipConfigContent: resuming && configInhibited });
  if (!resuming) {
    writeFileAtomicDurable(fs, journalPath, `${JSON.stringify({ version: 1, fromSha256: PREVIOUS_PIN, toSha256: PIN })}\n`);
  }
  if (!configInhibited) fs.chmodSync(configPath, 0o000);
  ctx.onMigrationStep?.('after-pin-config-inhibit');
  if (deps.scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
    if (!resuming) {
      writeFileAtomicDurable(fs, configPath, expected.config);
      if (pathExists(journalPath)) { fs.unlinkSync(journalPath); fsyncDirectory(fs, dir); }
    }
    throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  }
  const stagedInspect = resuming && configInhibited ? verifyInhibitedConfig(dir, configPath, expected.config) : null;
  if (current.sha256 === PREVIOUS_PIN) {
    writeFileAtomicDurable(fs, profilePath, `${JSON.stringify({ ...current, sha256: PIN })}\n`);
    ctx.onMigrationStep?.('after-pin-profile-commit');
  }
  writeFileAtomicDurable(fs, configPath, expected.config);
  if (stagedInspect && pathExists(stagedInspect)) { fs.unlinkSync(stagedInspect); fsyncDirectory(fs, dir); }
  else if (pathExists(inspectPath)) { fs.unlinkSync(inspectPath); fsyncDirectory(fs, dir); }
  ctx.onMigrationStep?.('after-pin-config-restore');
  if (pathExists(journalPath)) { fs.unlinkSync(journalPath); fsyncDirectory(fs, dir); }
  return deps.loadProfile(store, { verifyBinary, resolveCommonDir });
}

async function upgradeBuiltinProfilePin(ctx, deps) {
  const { raw, store, dir, configPath, profilePath, apply, common, verifyBinary, resolveCommonDir,
    probe, guardPort, scanProcesses } = ctx;
  const journalPath = path.join(dir, PIN_UPGRADE_JOURNAL_NAME);
  const resuming = pathExists(journalPath);
  if (resuming) {
    readPinJournal(journalPath);
    if (![PREVIOUS_PIN, PIN].includes(raw?.sha256)) throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
  }
  const configInhibited = !pathExists(configPath) || (fs.lstatSync(configPath).mode & 0o777) === 0o000;
  const serviceCheckoutReady = deps.serviceCheckoutSupportsBuiltin(raw.serviceCheckout);
  validateExisting(ctx, deps, serviceCheckoutReady, { skipConfigContent: resuming && configInhibited });
  const daemonReachable = await probe({ port: raw.port }), idleState = deps.checkStoreIdle(store);
  const processesClear = deps.scanProfileProcesses(dir, scanProcesses).status === 'clear';
  const canMigrate = !daemonReachable && idleState.idle && processesClear && serviceCheckoutReady;
  const details = { pinUpgrade: true, fromSha256: PREVIOUS_PIN, toSha256: PIN,
    fromAuthMode: 'builtin', toAuthMode: 'builtin' };
  if (!apply) return { ok: true, dryRun: true, alreadyMigrated: false, migrated: false, resumable: resuming,
    canMigrate, ...details, profileDir: dir, config: configPath, port: raw.port,
    daemonReachable, processesClear, ...idleState, serviceCheckoutReady };
  if (!serviceCheckoutReady) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  if (daemonReachable || !idleState.idle || !processesClear) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  const committed = await deps.withPortAndLock({ port: raw.port, common, guardPort }, () => {
    const hasJournal = pathExists(journalPath);
    if (hasJournal) readPinJournal(journalPath);
    const current = JSON.parse(readChecked(profilePath, 4096));
    if (!hasJournal && current.sha256 === PIN) {
      return { alreadyMigrated: true, loaded: deps.loadProfile(store, { verifyBinary, resolveCommonDir }) };
    }
    if (!deps.checkStoreIdle(store).idle || deps.scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
      throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    }
    if (!deps.serviceCheckoutSupportsBuiltin(current.serviceCheckout)) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
    if (JSON.stringify(current) !== JSON.stringify(raw)) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    return { alreadyMigrated: false, loaded: commitPinUpgrade(ctx, deps, { current, journalPath, resuming: hasJournal }) };
  });
  return { ok: true, dryRun: false, alreadyMigrated: committed.alreadyMigrated, migrated: !committed.alreadyMigrated,
    resumable: resuming, canMigrate: !committed.alreadyMigrated, ...details, profileDir: committed.loaded.dir,
    config: committed.loaded.config, port: committed.loaded.port, identity: committed.loaded.identity,
    daemonReachable: false, processesClear: true, pendingRuns: 0, activeRun: false, blocked: false, serviceCheckoutReady: true };
}

module.exports = { PIN_UPGRADE_JOURNAL_NAME, upgradeBuiltinProfilePin };
