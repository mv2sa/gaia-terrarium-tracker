'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  CAPTURED_EXEC_PATH, ELIGIBLE_FILE, LOADED_FILE, MAX_MANIFEST_BYTES, SCENARIOS, activateAdmission, bootIdentity,
  clearAdmission, isRecord, readPrivateBytes, sha256, validateAdmissionShape, writePrivateFile
} = require('./delivery-project-closeout-v2-isolation-admission');
const supervision = require('../../scripts/local-ci/delivery-supervision');
const { emitStartupFailure } = require('./delivery-project-closeout-v2-isolation-startup-diagnostics');

const PHASE_MARKER = '@@CLOSEOUT_PHASE:v1:';
const MASK_MARKER = '@@CLOSEOUT_MASK:v1:';
const FAILURE_MARKER = '@@CLOSEOUT_FAILURE:v1:';
const COMPLETION_MARKER = '@@CLOSEOUT_COMPLETE:v1:';
const CHILD_PHASES = new Set(['fixture', 'publicvalidation', 'Husky', 'transport-review']);
const MASK_NAMES = new Set(['public-set-077', 'public-restore-original',
  'owned-snapshot-set-002', 'owned-snapshot-restore-parent']);
const FAILURE_CATEGORIES = new Set(['filesystem-enoent', 'filesystem-eacces', 'filesystem-enospc',
  'module-not-found', 'assertion', 'unknown']);
const MAX_GROUPS = supervision.POLICY.groups;

let activeAdmission = null;

function monotonicNs() { return process.hrtime.bigint().toString(); }

function formatMask(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0o777) throw new Error('Owned child mask is invalid.');
  return value.toString(8).padStart(3, '0');
}

function emitPhase(phase, write = value => process.stderr.write(value)) {
  if (!activeAdmission || !CHILD_PHASES.has(phase)) throw new Error('Owned child phase is invalid.');
  try { write(`${PHASE_MARKER}${phase}\n`); } catch (_) { /* phase evidence never changes test behavior */ }
}

function failureCategory(error) {
  try {
    const categories = { ENOENT: 'filesystem-enoent', EACCES: 'filesystem-eacces', ENOSPC: 'filesystem-enospc',
      MODULE_NOT_FOUND: 'module-not-found' };
    if (categories[error?.code]) return categories[error.code];
    if (['AssertionError', 'JestAssertionError', 'MatcherError'].includes(error?.name) ||
        error && typeof error === 'object' && 'matcherResult' in error) return 'assertion';
  } catch (_) { /* malformed error objects map to unknown */ }
  return 'unknown';
}

function emitBodyFailure(record, phase, error, write = value => process.stderr.write(value)) {
  const scenarioId = record?.scenarioId;
  const validPhase = CHILD_PHASES.has(phase) ? phase : 'fixture';
  const category = failureCategory(error);
  if (!SCENARIOS[scenarioId] || !FAILURE_CATEGORIES.has(category)) return;
  const frame = `${FAILURE_MARKER}${process.pid}:${scenarioId}:${validPhase}:${category}\n`;
  try { write(frame); } catch (_) { /* never replace the same original test error */ }
}

function emitCompletion(record, boundary, loaded = null, write = value => process.stderr.write(value)) {
  if (!['body', 'scenario'].includes(boundary) || !SCENARIOS[record?.scenarioId]) return;
  const count = loaded?.count || 0, hash = loaded ? loaded.sha256 : '-';
  if (!Number.isSafeInteger(count) || count < 0 || count > 10000 ||
      loaded === null && count !== 0 || loaded !== null && !/^[a-f0-9]{64}$/.test(hash)) return;
  try { write(`${COMPLETION_MARKER}${process.pid}:${record.scenarioId}:${boundary}:${count}:${hash}\n`); }
  catch (_) { /* completion metadata never changes the real test result */ }
}

function readEligibleManifest(record, fsImpl = fs) {
  const file = path.join(record.ownedRoot, ELIGIBLE_FILE);
  const bytes = readPrivateBytes(file, { expectedRoot: record.ownedRoot,
    maxBytes: MAX_MANIFEST_BYTES, fsImpl });
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw new Error('Owned eligible source manifest is malformed.'); }
  if (!Buffer.from(`${JSON.stringify(document)}\n`).equals(bytes) || !isRecord(document) ||
       Object.keys(document).sort().join(',') !== 'entries,scenarioId,version' || document.version !== 1 ||
       document.scenarioId !== record.scenarioId ||
      !Array.isArray(document.entries) || document.entries.length !== record.coverageBinding.eligibleSourceCount ||
      sha256(bytes) !== record.coverageBinding.eligibleManifestSha256) {
    throw new Error('Owned eligible source manifest binding differs.');
  }
  let previous = '';
  const eligible = new Map();
  for (const entry of document.entries) {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== 'path,sha256' ||
        typeof entry.path !== 'string' || path.isAbsolute(entry.path) || entry.path.includes('\\') ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
        (previous && entry.path <= previous) || !/^[a-f0-9]{64}$/.test(entry.sha256 || '')) {
      throw new Error('Owned eligible source manifest entry is invalid.');
    }
    previous = entry.path;
    eligible.set(entry.path, entry.sha256);
  }
  return eligible;
}

function collectLoadedEligible(record, eligible, cacheKeys = () => Object.keys(require.cache), fsImpl = fs) {
  const keys = cacheKeys();
  if (!Array.isArray(keys) || keys.length > 100000 || keys.some(key => typeof key !== 'string')) {
    throw new Error('Owned Jest loaded-module inventory is invalid.');
  }
  const loaded = new Map();
  for (const key of keys) {
    if (typeof key !== 'string' || !path.isAbsolute(key) || path.normalize(key) !== key ||
        !key.startsWith(record.sourceRoot + path.sep)) continue;
    const relative = path.relative(record.sourceRoot, key).split(path.sep).join('/');
    const expectedSha = eligible.get(relative);
    if (!expectedSha) continue;
    const stat = fsImpl.lstatSync(key);
    if (!stat.isFile() || stat.isSymbolicLink() || fsImpl.realpathSync(key) !== key ||
        sha256(fsImpl.readFileSync(key)) !== expectedSha || loaded.has(relative)) {
      throw new Error('Owned Jest loaded-source identity differs.');
    }
    loaded.set(relative, expectedSha);
  }
  return [...loaded].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([sourcePath, hash]) => ({ path: sourcePath, sha256: hash }));
}

function writeLoadedEligible(record, cacheKeysImpl, fsImpl = fs) {
  if (!record.coverageBinding) return null;
  const eligible = readEligibleManifest(record, fsImpl);
  const document = { version: 1, scenarioId: record.scenarioId,
    entries: collectLoadedEligible(record, eligible, cacheKeysImpl, fsImpl) };
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`);
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('Owned loaded-source manifest exceeded its bound.');
  writePrivateFile(path.join(record.ownedRoot, LOADED_FILE), bytes, 0o600, fsImpl);
  return { count: document.entries.length, sha256: sha256(bytes) };
}

function writeOwnedMask(name, value) {
  if (!activeAdmission || !MASK_NAMES.has(name) ||
      activeAdmission.scenarioId === 'public-cli-hook' && !name.startsWith('public-') ||
      activeAdmission.scenarioId === 'owned-snapshot-mask' && !name.startsWith('owned-snapshot-')) {
    throw new Error('Owned mask write is outside the admitted child.');
  }
  if (name === 'public-set-077' && value !== 0o077 ||
      name === 'owned-snapshot-set-002' && value !== 0o002) throw new Error('Owned mask value differs from its fixed case.');
  const oldMask = process.umask(value);
  process.stderr.write(`${MASK_MARKER}${name}:${formatMask(oldMask)}:${formatMask(value)}:${process.pid}:${monotonicNs()}\n`);
  return oldMask;
}

function validGroup(group, bootId) {
  return isRecord(group) && Number.isSafeInteger(group.pid) && group.pid >= 2 &&
    group.pgid === group.pid && group.bootId === bootId && /^\d+$/.test(group.start || '');
}

function registerGroupsSynchronously(groups, control, spawnSyncImpl = spawnSync) {
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) throw new Error('Nested owned group list is invalid.');
  if (!groups.length) return;
  const input = Buffer.from(JSON.stringify(groups));
  if (input.length > 4096) throw new Error('Nested owned group list exceeded its bound.');
  const result = spawnSyncImpl(CAPTURED_EXEC_PATH, [__filename, '--register-groups'], {
    cwd: process.cwd(), env: { ...process.env, ...supervision.bridgeEnvironment(control) }, input,
    encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: supervision.POLICY.startupMs,
    killSignal: 'SIGKILL', maxBuffer: 4096
  });
  if (result.error || result.status !== 0 || result.signal) throw new Error('Nested owned group registration failed.');
}

function composeDeliverySupervision({ control, admissionRecord = activeAdmission,
  createSupervisionImpl = supervision.createSupervision, spawnSyncImpl = spawnSync,
  isObservationImpl = supervision.isSupervisionObservation } = {}) {
  if (!admissionRecord) throw new Error('Owned child supervision admission is unavailable.');
  validateAdmissionShape(admissionRecord);
  const outerControl = control || supervision.bridgeFromEnvironment();
  const seen = new Map();
  return async options => {
    if (!isRecord(options)) throw new Error('Owned delivery supervision options are invalid.');
    const originalObservation = options.onObservation;
    const onObservation = function observeAndRegister(record) {
      const returned = typeof originalObservation === 'function' ? originalObservation(record) : undefined;
      if (record?.type === 'registered') {
        if (!isObservationImpl(record) || record.registrationSealed ||
            record.supervisor?.pid !== process.pid || !record.owner ||
            record.owner.bootId !== record.supervisor.bootId || !Array.isArray(record.groups) ||
            record.groups.length > MAX_GROUPS) throw new Error('Nested owned group observation is untrusted.');
        const fresh = [];
        for (const group of record.groups) {
          if (!validGroup(group, record.supervisor.bootId)) throw new Error('Nested owned group identity is invalid.');
          const previous = seen.get(group.pid);
          if (previous && previous !== group.start) throw new Error('Nested owned group incarnation changed.');
          if (!previous) { seen.set(group.pid, group.start); fresh.push(group); }
        }
        registerGroupsSynchronously(fresh, outerControl, spawnSyncImpl);
      }
      return returned;
    };
    return createSupervisionImpl({ ...options, onObservation });
  };
}

async function runAdmittedScenario(record, body, dependencies = {}) {
  if (typeof body !== 'function') throw new Error('Owned child scenario body is missing.');
  let stage = 'bridge', controller, client;
  const startupFailure = error => emitStartupFailure(record.scenarioId, stage, error, dependencies.writeMarkerImpl);
  try {
    controller = dependencies.control || supervision.bridgeFromEnvironment();
    stage = 'connect';
    client = await (dependencies.connectSupervisionImpl || supervision.connectSupervision)(controller);
  } catch (error) { startupFailure(error); throw error; }
  activeAdmission = record;
  try { stage = 'activate'; activateAdmission(record); }
  catch (error) {
    try { await client.close(); } catch (_) { /* Preserve the activation failure. */ }
    activeAdmission = null;
    startupFailure(error);
    throw error;
  }
  let currentPhase = 'fixture';
  const emit = dependencies.writeMarkerImpl || (value => process.stderr.write(value));
  const emitFailure = dependencies.writeFailureImpl || emit;
  const phase = value => { currentPhase = value; emitPhase(value, emit); };
  const context = Object.freeze({ rootParent: record.ownedRoot, phase, writeMask: writeOwnedMask,
    createDeliverySupervision: () => composeDeliverySupervision({ control: controller }) });
  let runFailed = false, runFailure, result;
  let loadedManifest = null;
  let enteredFixture = false;
  try {
    stage = 'client-run';
    result = await client.run(async () => {
      enteredFixture = true;
      phase('fixture');
      let bodyResult;
      try { bodyResult = await body(context); }
      catch (error) {
        emitBodyFailure(record, currentPhase, error, emitFailure);
        throw error;
      }
      loadedManifest = writeLoadedEligible(record, dependencies.loadedCacheKeysImpl, dependencies.fsImpl || fs);
      emitCompletion(record, 'body', loadedManifest, emit);
      return bodyResult;
    });
  } catch (error) {
    if (!enteredFixture) startupFailure(error);
    runFailed = true;
    runFailure = error;
  } finally {
    let closeFailed = false, closeFailure;
    try { await client.close(); }
    catch (error) { closeFailed = true; closeFailure = error; }
    try { clearAdmission(); } finally { activeAdmission = null; }
    if (runFailed) throw runFailure;
    if (closeFailed) throw closeFailure;
  }
  emitCompletion(record, 'scenario', loadedManifest, emit);
  return result;
}

async function registerGroupsEntrypoint() {
  try {
    const input = fs.readFileSync(0);
    if (!input.length || input.length > 4096) throw new Error('Nested owned group input is invalid.');
    const groups = JSON.parse(input.toString('utf8'));
    const boot = bootIdentity();
    if (!Array.isArray(groups) || groups.length > MAX_GROUPS || groups.some(group =>
      !isRecord(group) || Object.keys(group).sort().join(',') !== 'bootId,pgid,pid,start' || !validGroup(group, boot))) {
      throw new Error('Nested owned group list is invalid.');
    }
    const client = await supervision.connectSupervision(supervision.bridgeFromEnvironment());
    try {
      for (const group of groups) {
        const current = supervision.identity(group.pid);
        if (current.start !== group.start || current.group !== group.pgid || bootIdentity() !== group.bootId) {
          throw new Error('Nested owned group incarnation changed.');
        }
        await client.registerGroup(group.pid);
      }
    } finally { client.close(); }
    process.exitCode = 0;
  } catch (_) { process.exitCode = 1; }
}

if (require.main === module && process.argv[2] === '--register-groups') registerGroupsEntrypoint();

// Internal call graph: runAdmittedScenario -> emitters, writeLoadedEligible -> collectLoadedEligible,
// composeDeliverySupervision -> registerGroupsSynchronously.
module.exports = { PHASE_MARKER, MASK_MARKER, FAILURE_MARKER, COMPLETION_MARKER, FAILURE_CATEGORIES,
  writeOwnedMask, failureCategory, readEligibleManifest, writeLoadedEligible,
  composeDeliverySupervision, runAdmittedScenario, registerGroupsSynchronously };
