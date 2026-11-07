'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const admission = require('./delivery-project-closeout-v2-isolation-admission');
const supervision = require('../../scripts/local-ci/delivery-supervision');

const PHASE_MARKER = '@@CLOSEOUT_PHASE:v1:';
const MASK_MARKER = '@@CLOSEOUT_MASK:v1:';
const FAILURE_MARKER = '@@CLOSEOUT_FAILURE:v1:';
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
  if (!admission.SCENARIOS[scenarioId] || !FAILURE_CATEGORIES.has(category)) return;
  const frame = `${FAILURE_MARKER}${process.pid}:${scenarioId}:${validPhase}:${category}\n`;
  try { write(frame); } catch (_) { /* never replace the same original test error */ }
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
  return admission.isRecord(group) && Number.isSafeInteger(group.pid) && group.pid >= 2 &&
    group.pgid === group.pid && group.bootId === bootId && /^\d+$/.test(group.start || '');
}

function registerGroupsSynchronously(groups, control, spawnSyncImpl = spawnSync) {
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) throw new Error('Nested owned group list is invalid.');
  if (!groups.length) return;
  const input = Buffer.from(JSON.stringify(groups));
  if (input.length > 4096) throw new Error('Nested owned group list exceeded its bound.');
  const result = spawnSyncImpl(admission.CAPTURED_EXEC_PATH, [__filename, '--register-groups'], {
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
  admission.validateAdmissionShape(admissionRecord);
  const outerControl = control || supervision.bridgeFromEnvironment();
  const seen = new Map();
  return async options => {
    if (!admission.isRecord(options)) throw new Error('Owned delivery supervision options are invalid.');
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
  const controller = dependencies.control || supervision.bridgeFromEnvironment();
  const client = await (dependencies.connectSupervisionImpl || supervision.connectSupervision)(controller);
  activeAdmission = record;
  admission.activateAdmission(record);
  let currentPhase = 'fixture';
  const emit = dependencies.writeMarkerImpl || (value => process.stderr.write(value));
  const emitFailure = dependencies.writeFailureImpl || emit;
  const phase = value => { currentPhase = value; emitPhase(value, emit); };
  const context = Object.freeze({ rootParent: record.ownedRoot, phase, writeMask: writeOwnedMask,
    createDeliverySupervision: () => composeDeliverySupervision({ control: controller }) });
  let runFailed = false, runFailure, result;
  try {
    result = await client.run(async () => {
      phase('fixture');
      try { return await body(context); }
      catch (error) {
        emitBodyFailure(record, currentPhase, error, emitFailure);
        throw error;
      }
    });
  } catch (error) {
    runFailed = true;
    runFailure = error;
  } finally {
    let closeFailed = false, closeFailure;
    try { await client.close(); }
    catch (error) { closeFailed = true; closeFailure = error; }
    try { admission.clearAdmission(); } finally { activeAdmission = null; }
    if (runFailed) throw runFailure;
    if (closeFailed) throw closeFailure;
  }
  return result;
}

async function registerGroupsEntrypoint() {
  try {
    const input = fs.readFileSync(0);
    if (!input.length || input.length > 4096) throw new Error('Nested owned group input is invalid.');
    const groups = JSON.parse(input.toString('utf8'));
    const boot = admission.bootIdentity();
    if (!Array.isArray(groups) || groups.length > MAX_GROUPS || groups.some(group =>
      !admission.isRecord(group) || Object.keys(group).sort().join(',') !== 'bootId,pgid,pid,start' || !validGroup(group, boot))) {
      throw new Error('Nested owned group list is invalid.');
    }
    const client = await supervision.connectSupervision(supervision.bridgeFromEnvironment());
    try {
      for (const group of groups) {
        const current = supervision.identity(group.pid);
        if (current.start !== group.start || current.group !== group.pgid || admission.bootIdentity() !== group.bootId) {
          throw new Error('Nested owned group incarnation changed.');
        }
        await client.registerGroup(group.pid);
      }
    } finally { client.close(); }
    process.exitCode = 0;
  } catch (_) { process.exitCode = 1; }
}

if (require.main === module && process.argv[2] === '--register-groups') registerGroupsEntrypoint();

module.exports = { PHASE_MARKER, MASK_MARKER, FAILURE_MARKER, FAILURE_CATEGORIES,
  writeOwnedMask, emitPhase, failureCategory, emitBodyFailure, composeDeliverySupervision,
  runAdmittedScenario, registerGroupsSynchronously };
